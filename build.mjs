// 기상청 지상(종관, ASOS) 일자료를 해마다 파일 하나로 만든다. 매일 GitHub Actions가 돌린다(.github/workflows/update.yml).
// 자료: 기상청 지상(종관, ASOS) 일자료 조회서비스(공공데이터포털 15059093), 공공누리 제1유형(출처 표시).
// 실행: KMA_SERVICE_KEY=... node build.mjs [연도...]   (연도를 안 주면 어제가 속한 해, 1월 초에는 지난해도)
// 키는 화면에 찍지 않는다.
//
// <연도>.bin (리틀 엔디언): int16 관측소 수, 그 뒤 관측소마다
//   int16 관측소 번호, int32 바이트 길이, 그 길이만큼의 관측소 자료
// 관측소 자료는 인생 한 장 앱에 담긴 assets/weather/<관측소>.bin과 같은 형식:
//   int32 첫날 epochDay, int32 날 수, 그 뒤 하루마다 7바이트
//   int16 최고기온×10, int16 최저기온×10 (없으면 -32768), uint16 강수량×10, uint8 하늘(아래 SKY 순서, 255 = 모름)
import { writeFileSync, readFileSync, existsSync } from 'node:fs';

const KEY = process.env.KMA_SERVICE_KEY;
if (!KEY) { console.error('KMA_SERVICE_KEY가 없어요.'); process.exit(1); }

// 날짜도감·인생 한 장과 같은 19곳.
const STATIONS = [108, 112, 119, 101, 105, 131, 133, 146, 156, 165, 168, 143, 136, 138, 152, 155, 159, 184, 189];
const SKY = ['Clear', 'PartlyCloudy', 'Overcast', 'Fog', 'Rain', 'Storm', 'Snow', 'Dry'];

const yesterday = new Date(Date.now() + 9 * 3600000 - 86400000); // 한국 시각 기준 어제
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const lastYear = yesterday.getUTCFullYear();
const years = process.argv.slice(2).map(Number);
if (years.length === 0) {
  years.push(lastYear);
  if (yesterday.getUTCMonth() === 0 && yesterday.getUTCDate() <= 10) years.unshift(lastYear - 1);
}

async function fetchYear(stn, year) {
  const start = `${year}0101`;
  const end = year === lastYear ? ymd(yesterday) : `${year}1231`;
  const key = KEY.includes('%') ? KEY : encodeURIComponent(KEY);
  const url = 'https://apis.data.go.kr/1360000/AsosDalyInfoService/getWthrDataList' +
    `?serviceKey=${key}&pageNo=1&numOfRows=400&dataType=JSON&dataCd=ASOS&dateCd=DAY&startDt=${start}&endDt=${end}&stnIds=${stn}`;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const text = (await (await fetch(url)).text()).trim();
      if (text.startsWith('<')) throw new Error('XML 오류 응답: ' + (text.match(/<returnAuthMsg>([^<]*)/)?.[1] || text.slice(0, 120)));
      const json = JSON.parse(text).response;
      const code = json.header.resultCode;
      if (code === '03') return [];
      if (code !== '00') throw new Error(`resultCode ${code} ${json.header.resultMsg}`);
      return json.body?.items?.item ?? [];
    } catch (e) {
      if (attempt === 5) throw new Error(`${stn} ${year}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

// 날짜도감의 skyOf와 같은 규칙(눈 > 뇌우 > 비 > 안개 > 운량).
function sky(rain, snow, cloud, ph, rainMeasured) {
  const has = (...w) => w.some((x) => ph.includes(x));
  if ((snow ?? 0) > 0 || has('{눈}', '{진눈깨비}', '{소낙눈}')) return 'Snow';
  if (has('{뇌전}')) return 'Storm';
  if ((rain ?? 0) > 0 || has('{비}', '{소나기}', '{이슬비}')) return 'Rain';
  if (has('{안개}')) return 'Fog';
  if (cloud == null) return rainMeasured ? 'Dry' : null;
  if (cloud <= 5) return 'Clear';
  if (cloud <= 8) return 'PartlyCloudy';
  return 'Overcast';
}
const num = (v) => { const n = parseFloat(String(v ?? '').trim()); return Number.isFinite(n) ? n : null; };
const epochDay = (s) => Math.floor(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000);
const isoOf = (e) => new Date(e * 86400000).toISOString().slice(0, 10);

function encode(items) {
  const days = new Map(items.map((it) => [epochDay(it.tm), it]));
  if (days.size === 0) return null;
  const first = Math.min(...days.keys()), last = Math.max(...days.keys());
  const n = last - first + 1;
  const buf = Buffer.alloc(8 + n * 7);
  buf.writeInt32LE(first, 0); buf.writeInt32LE(n, 4);
  for (let i = 0; i < n; i++) {
    const o = 8 + i * 7, it = days.get(first + i);
    const max = num(it?.maxTa), min = num(it?.minTa), rain = num(it?.sumRn), snow = num(it?.ddMefs), cloud = num(it?.avgTca);
    buf.writeInt16LE(max == null ? -32768 : Math.round(max * 10), o);
    buf.writeInt16LE(min == null ? -32768 : Math.round(min * 10), o + 2);
    buf.writeUInt16LE(rain == null || rain <= 0 ? 0 : Math.min(65535, Math.round(rain * 10)), o + 4);
    const s = it ? sky(rain, snow, cloud, String(it.iscs ?? ''), String(it?.sumRn ?? '').trim() !== '' || rain != null) : null;
    buf.writeUInt8(s == null ? 255 : SKY.indexOf(s), o + 6);
  }
  return { buf, first, last };
}

const index = existsSync('index.json') ? JSON.parse(readFileSync('index.json', 'utf8')) : { years: {} };
for (const year of years) {
  const parts = [];
  let lastDay = null;
  for (let i = 0; i < STATIONS.length; i += 4) {
    const batch = await Promise.all(STATIONS.slice(i, i + 4).map(async (stn) => ({ stn, enc: encode(await fetchYear(stn, year)) })));
    for (const { stn, enc } of batch) {
      if (!enc) continue;
      const head = Buffer.alloc(6); head.writeInt16LE(stn, 0); head.writeInt32LE(enc.buf.length, 2);
      parts.push(head, enc.buf);
      lastDay = Math.max(lastDay ?? enc.last, enc.last);
    }
  }
  const count = parts.length / 2;
  if (count < 15) throw new Error(`${year}: 관측소 ${count}곳만 받았어요. 파일을 바꾸지 않아요.`);
  const top = Buffer.alloc(2); top.writeInt16LE(count, 0);
  const file = Buffer.concat([top, ...parts]);
  writeFileSync(`${year}.bin`, file);
  index.years[year] = { lastDay: isoOf(lastDay), stations: count, bytes: file.length };
  console.log(year, index.years[year]);
}
const all = Object.values(index.years).map((y) => y.lastDay).sort();
index.lastDay = all[all.length - 1];
index.source = '기상청 지상(종관, ASOS) 일자료 조회서비스(공공데이터포털 15059093), 공공누리 제1유형';
index.format = 'README.md';
writeFileSync('index.json', JSON.stringify(index, null, 2) + '\n');
