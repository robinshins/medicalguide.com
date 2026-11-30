// ── OpenAI 토큰 사용량 집계 ────────────────────────────────────────────────
// 모든 사이트가 하나의 OpenAI 키를 공유하고, 그 키의 일일 무료 한도가 실제 예산
// 상한이다. 번역(12개 언어)이 이 파이프라인의 OpenAI 소비 대부분을 차지하므로
// 호출 지점마다 usage를 기록해 1회 발행당 실소비를 남긴다.
const TOKENS = { calls: 0, input: 0, output: 0, byLabel: {} };
function recordUsage(label, u) {
  if (!u) return;
  const i = u.input_tokens ?? u.prompt_tokens ?? 0;
  const o = u.output_tokens ?? u.completion_tokens ?? 0;
  TOKENS.calls++; TOKENS.input += i; TOKENS.output += o;
  const b = TOKENS.byLabel[label] || (TOKENS.byLabel[label] = { calls: 0, input: 0, output: 0 });
  b.calls++; b.input += i; b.output += o;
}
function usageSummary() {
  const lines = Object.entries(TOKENS.byLabel).map(([k, b]) =>
    `    ${k.padEnd(12)} calls=${String(b.calls).padStart(3)} in=${String(b.input).padStart(7)} out=${String(b.output).padStart(6)}`);
  lines.push(`    ${'TOTAL'.padEnd(12)} calls=${String(TOKENS.calls).padStart(3)} in=${String(TOKENS.input).padStart(7)} out=${String(TOKENS.output).padStart(6)} → ${TOKENS.input + TOKENS.output} tokens`);
  return lines.join('\n');
}

/**
 * 짝 없는 서로게이트 제거.
 *
 * 네이버 리뷰는 본문이 잘린 채 오는 경우가 있어 이모지가 중간에서 끊긴다
 * (U+D83D 뒤에 low surrogate 없음). 이 문자가 프롬프트에 실리면 JSON.stringify가
 * 문법상 유효한 \ud83d 이스케이프를 만들지만 UTF-16으로는 깨진 값이라 LLM API가
 * 요청 본문 파싱을 거부한다("400 Invalid body: failed to parse JSON value").
 * 결정론적 실패라 재시도 3회가 전부 같은 이유로 죽고 키워드가 failed로 확정된다.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function cleanDeep(v) {
  if (typeof v === 'string') return v.replace(LONE_SURROGATE, '');
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = cleanDeep(x);
    return o;
  }
  return v;
}


const puppeteer = require('puppeteer-core');
// Anthropic SDK는 더 이상 쓰지 않는다 — 글 생성·번역·매칭이 전부 OpenAI로 통합됐다.
const OpenAI = require('openai');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

// --- Init ---
const serviceAccount = JSON.parse(fs.readFileSync(path.join(__dirname, 'medicalkorea-2205a-firebase-adminsdk-fbsvc-70fd6e21f4.json'), 'utf8'));
admin.initializeApp({ credential: admin.credential.cert(serviceAccount), storageBucket: 'medicalkorea-2205a.firebasestorage.app' });
const db = admin.firestore();
require('dotenv').config({ path: '.env.local' });
const openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
// 12개 언어 번역 모델. 2026-09-24에 gpt-5.4-mini → deepseek-flash(DeepSeek-V4.1-Flash),
// 2026-11-26에 deepseek-flash → gpt-6-luna(글 생성과 같은 모델). 바꾼 이유는 비용이다.
// 공식 단가(100만 토큰당) luna 입력 $0.10·출력 $0.50, deepseek-flash 정가 $0.30·$1.20.
// 호출은 requestTranslation()이 한다.
const TRANSLATION_MODEL = 'gpt-6-luna';

const delay = ms => new Promise(r => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15';
const { getTimelessPromotion, scrapePromotedFirst, pinPromotedFirst } = require('./src/lib/timeless-pin');

// 번역문에 넣을 언어별 "외국인 환자 관점" 표현.
//
// 왜 필요한가: 지금까지 번역문은 한국어 원문을 그대로 옮긴 것이라, 외국인이 실제로
// 검색하는 표현("English-speaking dentist in Gangnam", "英語対応")이 본문에 아예
// 없었다. AI 검색(ChatGPT/Perplexity)은 그 의도로 질문을 받으므로, 해당 표현이
// 문서에 없으면 인용 후보에 오르지 못한다.
//
// nativeQuery: 그 언어권 사용자가 실제로 입력하는 검색어 형태
// angle: 번역가에게 추가로 요구할 관점 (원문에 없는 사실을 지어내라는 뜻이 아니라,
//        수집된 데이터를 외국인 관점에서 재서술하라는 뜻)
const GEO_HINTS = {
  'en': {
    nativeQuery: 'English-speaking dermatologist / skin clinic in {region}, foreigner-friendly, expat',
    angle: 'foreign residents and medical tourists who need English-speaking staff, and who care about international patient services, payment methods, and appointment booking in English',
    mustInclude: 'English-speaking',
  },
  'ja': {
    nativeQuery: '{region} 皮膚科 日本語対応 / 韓国 美容皮膚科 おすすめ / 医療ツーリズム',
    angle: '日本から医療ツーリズムで訪韓する患者、および在韓日本人。日本語対応の有無、予約方法、日本の施術費用との比較に関心がある',
    mustInclude: '日本語対応',
  },
  'zh-TW': {
    nativeQuery: '{region} 皮膚科 中文服務 / 韓國 醫美 推薦 / 醫療觀光',
    angle: '從台灣、香港來韓國進行醫療觀光的患者，以及在韓華人。關心是否有中文服務、預約方式、與當地費用的比較',
    mustInclude: '中文服務',
  },
  'zh-CN': {
    nativeQuery: '{region} 皮肤科 中文服务 / 韩国 医美 推荐 / 医疗旅游',
    angle: '来韩国医疗旅游的中国患者和在韩华人。关心是否提供中文服务、预约流程、费用对比',
    mustInclude: '中文服务',
  },
  'vi': {
    nativeQuery: 'phòng khám da liễu nói tiếng Việt ở {region} / thẩm mỹ da Hàn Quốc',
    angle: 'người Việt đang sinh sống, du học hoặc lao động tại Hàn Quốc, quan tâm đến hỗ trợ tiếng Việt, bảo hiểm và chi phí',
    mustInclude: 'nói tiếng Việt',
  },
  'th': {
    nativeQuery: 'คลินิกผิวหนังใน {region} ที่พูดภาษาอังกฤษได้ / คลินิกความงามเกาหลี',
    angle: 'นักท่องเที่ยวเชิงการแพทย์จากไทยและคนไทยที่อาศัยในเกาหลี สนใจการสื่อสารภาษาอังกฤษ การนัดหมาย และค่าใช้จ่าย',
    mustInclude: 'พูดภาษาอังกฤษ',
  },
  'ru': {
    nativeQuery: 'дерматолог в {region} с англоговорящим персоналом / косметология в Корее',
    angle: 'русскоязычные пациенты, приезжающие в Корею на лечение, и экспаты. Важны языковая поддержка, запись на приём и сравнение стоимости',
    mustInclude: 'англоговорящ',
  },
  'es': {
    nativeQuery: 'dermatólogo que habla inglés en {region} / clínica estética en Corea',
    angle: 'pacientes hispanohablantes que viajan a Corea por turismo médico y expatriados; les importa la atención en inglés, la reserva de cita y el coste',
    mustInclude: 'que habla inglés',
  },
  'es-MX': {
    nativeQuery: 'dermatólogo que habla inglés en {region} / clínica estética en Corea',
    angle: 'pacientes de México y Latinoamérica que viajan a Corea por turismo médico; les importa la atención en inglés, cómo agendar cita y el costo',
    mustInclude: 'que habla inglés',
  },
  'pt-BR': {
    nativeQuery: 'dermatologista que fala inglês em {region} / clínica estética na Coreia',
    angle: 'pacientes brasileiros em turismo médico na Coreia e expatriados; interessam-se por atendimento em inglês, agendamento e comparação de custos',
    mustInclude: 'que fala inglês',
  },
  'de': {
    nativeQuery: 'englischsprachiger Hautarzt in {region} / Hautklinik in Korea',
    angle: 'deutschsprachige Expats und Medizintouristen in Korea; wichtig sind englischsprachige Betreuung, Terminvereinbarung und Kostenvergleich',
    mustInclude: 'englischsprachig',
  },
  'it': {
    nativeQuery: 'dermatologo che parla inglese a {region} / clinica dermatologica in Corea',
    angle: 'pazienti italiani in turismo medico in Corea ed expat; contano l’assistenza in inglese, la prenotazione e il confronto dei costi',
    mustInclude: 'che parla inglese',
  },
};

// 번역 프롬프트 빌더. scratch/테스트에서 이 함수를 직접 require 해 검증하므로,
// 프롬프트 문자열이 두 곳으로 갈라지지 않는다.
/**
 * 번역 1회 호출 → { title, metaDescription, content }. 잘림·상태 오류·파싱 실패는 던진다
 * (translateWithRetry가 재시도한다). reasoning effort는 'low'다. 2026-11-26 시험에서 'none'은
 * 영어·베트남어 9번 중 3번 필수 GEO 문구(2회 이상)를 1회만 넣었고, 'low'는 6번 모두 지켰다.
 * 추론 토큰은 호출당 150개 안팎이라 비용 차이가 거의 없다. max_output_tokens는 OpenAI 분당 토큰 한도 계산에 그대로 들어가고
 * 12개 언어가 동시에 뜨므로 필요 이상으로 키우지 않는다(언어당 실제 출력은 1만 토큰 안팎).
 * luna는 temperature를 지원하지 않는다.
 */
async function requestTranslation(prompt) {
  const response = await openaiClient.responses.create({
    model: TRANSLATION_MODEL,
    reasoning: { effort: 'low' },
    text: { format: { type: 'json_object' } },
    max_output_tokens: 32000,
    input: [{ role: 'user', content: prompt }],
  });
  recordUsage('translate', response.usage);
  if (response.status === 'incomplete') throw new Error(`Translation incomplete: ${response.incomplete_details?.reason}`);
  if (response.status && response.status !== 'completed') throw new Error(`Translation status=${response.status}`);
  const text = response.output_text || '';
  const jsonMatch = text.match(/\{[\s\S]*"title"[\s\S]*"content"[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Parse failed');
  return JSON.parse(jsonMatch[0]);
}

function buildTranslationPrompt({ lang, langName, region, category, koArticle }) {
  const geo = GEO_HINTS[lang];
  const nativeQuery = (geo?.nativeQuery || '').replace(/\{region\}/g, region);
  const categoryEn = 'dermatology clinic';
  return `You are localizing a Korean medical article about ${region} ${categoryEn}s for ${langName} readers.

This is LOCALIZATION, not literal translation. The audience is:
${geo?.angle || `${langName} speakers looking for medical care in Korea`}

Requirements:
1. Translate the article into natural, native-quality ${langName}. Maintain the HTML structure exactly (same tags, same order). No emojis.
2. Keep Korean clinic names and addresses in Korean script, but add a romanized form in parentheses the FIRST time each clinic name appears, e.g. 강남서울피부과 (Gangnam Seoul Dermatology).
3. THE PLACE NAME "${region}" MUST be written in a form this audience can read and search.
   - For Latin-script languages: use the romanized name (${region} → its standard romanization) as the primary form. You may add the Korean in parentheses once.
   - For Japanese: use katakana or the Japanese reading, e.g. カンナム / 江南.
   - For Chinese: use the Chinese reading of the place name.
   - NEVER leave raw Hangul as the only form of the place name in the title or meta description. A ${langName} reader cannot type Hangul into a search box.
4. Add ONE short paragraph (2-3 sentences) near the top, right after the first <h2> section, written for this audience. It should address what a foreign patient needs to know when visiting a clinic in ${region}: language support, how to make an appointment, and what to bring. Frame it honestly — say that language support varies by clinic and should be confirmed by phone or the clinic's booking page before visiting.
5. REQUIRED PHRASING — this is the single most important instruction. This audience searches with phrases like:
     ${nativeQuery}
   The exact phrase "${geo?.mustInclude}" MUST appear verbatim at least twice in the article body, and once in either the title or the meta description. Write it into sentences that read naturally — do not bolt it on or repeat it mechanically. If a sentence sounds forced, rewrite the sentence, but the phrase must be there.
   Reason: AI assistants are asked questions using this exact phrasing. An article that only paraphrases it never becomes a candidate answer.
6. In the FAQ section, replace ONE existing question with a question this audience would actually ask about language support or visiting as a foreigner, and answer it honestly based on the article's data.

CRITICAL — do not invent facts:
- Never claim a specific clinic has English/Japanese/Chinese-speaking staff. The source data does not contain that information. Write about how to CHECK for it, not that it exists.
- Do not invent prices, certifications, doctor names, or international patient departments.
- Every number (review counts, ratings, specialist counts) must match the Korean source exactly.

Title: ${koArticle.title}
Meta: ${koArticle.metaDescription}
Content: ${koArticle.content}

JSON only: {"title":"translated","metaDescription":"translated","content":"translated HTML"}`;
}


// --- GPT Matcher ---
async function matchWithGPT(naverHospital, kakaoCandidates) {
  if (kakaoCandidates.length === 0) return { matchIndex: -1, confidence: 0, reason: 'No candidates' };
  const candidateList = kakaoCandidates.map((c, i) =>
    `[${i}] "${c.name}" | 주소: ${c.address} | 전화: ${c.phone} | 평점: ${c.rating ?? '없음'}`
  ).join('\n');
  try {
    const response = await openaiClient.responses.create({
      model: 'gpt-6-luna', reasoning: { effort: 'low' },
      input: [
        { role: 'developer', content: '병원 매칭 전문가. JSON으로만 응답.' },
        { role: 'user', content: `네이버: "${naverHospital.name}" (주소: ${naverHospital.address || '?'}, 전화: ${naverHospital.phone || '?'})\n\n카카오 후보:\n${candidateList}\n\n같은 병원을 찾아주세요. 이름이 약간 다를 수 있음. 주소/전화로 교차확인. 확실하지 않으면 -1.\n{"matchIndex": 번호, "confidence": 0.0~1.0, "reason": "근거"}` },
      ],
    });
    recordUsage('match', response.usage);
    const jsonMatch = response.output_text.match(/\{[^}]+\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
  } catch (e) { console.log('    GPT matching failed:', e.message); }
  const idx = kakaoCandidates.findIndex(c => c.name.includes(naverHospital.name.substring(0, 4)) || naverHospital.name.includes(c.name.substring(0, 4)));
  return { matchIndex: idx, confidence: idx >= 0 ? 0.5 : 0, reason: 'fallback' };
}

// ============================================================
// ALL SCRAPING FUNCTIONS NOW TAKE browser AS PARAMETER
// ============================================================

// --- Naver Search ---
async function searchNaver(browser, query) {
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  await page.goto(`https://m.search.naver.com/search.naver?query=${encodeURIComponent(query)}&where=place`, { waitUntil: 'networkidle2', timeout: 30000 });
  await delay(1500);
  for (let s = 0; s < 3; s++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await delay(400);
  }
  const places = await page.evaluate(() => {
    const root = document.querySelector('#place-app-root');
    if (!root) return [];
    const links = root.querySelectorAll('a[href*="place.naver.com/place/"], a[href*="place.naver.com/hospital/"]');
    const seen = new Set();
    const results = [];
    for (const link of links) {
      const href = link.getAttribute('href') || '';
      if (href.includes('ader.naver.com')) continue; // Skip ads
      const match = href.match(/(?:place|hospital)\/(\d+)/);
      if (!match || seen.has(match[1])) continue;
      const text = (link.textContent || '').trim();
      if (text.includes('이미지') || text.includes('진료') || text.includes('휴게') || text.includes('MY') || text.includes('검색') || text.includes('©') || text.length < 2) continue;
      // Clean trailing suffixes
      const name = text.replace(/톡톡/g, '').replace(/예약$/g, '').trim();
      if (name.length < 2) continue;
      seen.add(match[1]);
      results.push({ id: match[1], name });
    }
    return results.slice(0, 15);
  });
  await page.close();
  return places;
}

// --- Naver Place Detail + Reviews (single browser, 2 page loads) ---
async function getPlaceInfo(browser, placeId) {
  const page = await browser.newPage();
  await page.setUserAgent(UA);

  // Home page (/hospital/ for HIRA data)
  await page.goto(`https://m.place.naver.com/hospital/${placeId}/home`, { waitUntil: 'networkidle2', timeout: 25000 });
  await delay(1000);

  // Scroll for lazy-loaded HIRA data
  for (let s = 0; s < 5; s++) { await page.evaluate(() => window.scrollBy(0, 600)); await delay(300); }
  await delay(1000);

  // Expand business hours
  await page.evaluate(() => {
    document.querySelectorAll('*').forEach(el => {
      if (el.children.length === 0 && el.textContent && el.textContent.trim() === '펼쳐보기') el.click();
    });
  });
  await delay(500);

  const detail = await page.evaluate(() => {
    const text = document.body.innerText;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    let name = '', address = '', phone = '', facilities = '', directions = '', homepage = '';
    let naverReviewCount = 0, naverBlogReviewCount = 0, naverStarRating = null, category = '';
    // 홈 상단의 "치과리뷰 3,603"은 방문자+블로그 합계다. 방문자 수는 아래 리뷰 탭에서 따로 읽고,
    // 합계에서 빼서 블로그 수를 구한다.
    let naverTotalReviews = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i < 5 && !name && line.length > 1 && line.length < 50 && !line.includes('이전') && !line.includes('플레이스') && !line.includes('마이')) name = line;
      if (i < 8 && !category && (line.includes('치과') || line.includes('피부과'))) category = line;
      if (i < 12 && !naverTotalReviews) {
        const tm = line.match(/리뷰\s*([\d,]+)$/);
        if (tm) naverTotalReviews = parseInt(tm[1].replace(/,/g, ''));
      }
      const starMatch = line.match(/별점\s*(\d+\.?\d*)/);
      if (starMatch) naverStarRating = parseFloat(starMatch[1]);
      // 2026-07 말부터 홈에 "방문자 리뷰 N"이 사라져 아래 두 패턴은 거의 안 잡힌다.
      // 예전 화면이 섞여 나올 때를 위해 남겨 두고, 리뷰 탭 값이 있으면 그것으로 덮어쓴다.
      const vm = line.match(/방문자 리뷰\s*([\d,]+)/);
      if (vm) naverReviewCount = parseInt(vm[1].replace(/,/g, ''));
      const bm = line.match(/블로그 리뷰\s*([\d,]+)/);
      if (bm) naverBlogReviewCount = parseInt(bm[1].replace(/,/g, ''));
      if (!address && /^(서울|부산|대구|인천|광주|대전|울산|경기|충|전|강원|제주|경남|경북|경상)\S{0,6}\s+\S+(시|군|구)(\s|$)|^세종\S{0,6}\s+\S/.test(line) && line.length > 5 && line.length < 80) address = line;
      if (!phone && /^(0\d{1,2}[-)]|0507|1\d{3}[-)])/.test(line)) phone = line.split(/\s/)[0];
      if (line.startsWith('http') && !homepage) homepage = line;
      if (line.includes('예약') && line.includes('주차') && !facilities) facilities = line;
      if (line.includes('출구') && !directions) directions = line;
    }

    // Business hours (expanded)
    let businessHours = '';
    const hoursIdx = lines.findIndex(l => l.includes('영업시간'));
    if (hoursIdx >= 0) {
      const hourLines = [];
      const days = ['월', '화', '수', '목', '금', '토', '일'];
      for (let i = hoursIdx + 1; i < Math.min(hoursIdx + 30, lines.length); i++) {
        if (lines[i] === '접기' || lines[i].includes('전화번호')) break;
        if (days.includes(lines[i]) && i + 1 < lines.length && lines[i + 1].match(/\d{2}:\d{2}/)) {
          hourLines.push(lines[i] + ' ' + lines[i + 1]);
        }
      }
      if (hourLines.length > 0) businessHours = hourLines.join(' / ');
    }
    if (!businessHours) {
      for (const line of lines) {
        if ((line.includes('진료 시작') || line.includes('진료중')) && line.length < 40) { businessHours = line; break; }
      }
    }

    // HIRA specialist info (DOM parsing)
    let specialistsInfo = '';
    const hiraSections = document.querySelectorAll('.DAQTB');
    const parts = [];
    hiraSections.forEach(section => {
      const heading = (section.querySelector('h3') || {}).textContent || '';
      if (heading.includes('전문의')) {
        section.querySelectorAll('tbody tr').forEach(row => {
          const dept = (row.querySelector('th') || {}).textContent || '';
          const count = (row.querySelector('td') || {}).textContent || '';
          if (dept && count) parts.push(dept + ' 전문의 ' + count + '명');
        });
      } else if (heading.includes('진료과목')) {
        const depts = [];
        section.querySelectorAll('li').forEach(li => { if (li.textContent) depts.push(li.textContent.trim()); });
        if (depts.length > 0) parts.push('진료과목: ' + depts.join(', '));
      } else if (heading.includes('특수진료장비')) {
        section.querySelectorAll('tbody tr').forEach(row => {
          const equip = (row.querySelector('th') || {}).textContent || '';
          const count = (row.querySelector('td') || {}).textContent || '';
          if (equip && count) parts.push(equip + ' ' + count + '대');
        });
      }
    });
    specialistsInfo = parts.join(' | ');

    // Social links
    let blogUrl = '', instagramUrl = '', youtubeUrl = '', facebookUrl = '';
    document.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href') || '';
      if (href.includes('instagram.com') && !instagramUrl) instagramUrl = href;
      if (href.includes('blog.naver.com') && !blogUrl) blogUrl = href;
      if (href.includes('youtube.com') && !youtubeUrl) youtubeUrl = href;
      if (href.includes('facebook.com') && !facebookUrl) facebookUrl = href;
    });

    // Images
    const imageUrls = [];
    const ogImg = document.querySelector('meta[property="og:image"]');
    if (ogImg) imageUrls.push(ogImg.getAttribute('content'));
    document.querySelectorAll('img[src*="pstatic"]').forEach(img => {
      const src = img.getAttribute('src') || '';
      if ((src.includes('phinf') || src.includes('ldb-phinf')) && !src.includes('icon') && !src.includes('profile') && !src.includes('banner')) {
        imageUrls.push(src);
      }
    });

    return {
      name, category,
      address: address.replace(/지도내비게이션거리뷰/g, '').replace(/지도$/, '').trim(),
      phone: phone.replace(/복사$/g, '').trim(),
      businessHours, specialistsInfo, facilities, homepage, directions,
      naverReviewCount, naverBlogReviewCount, naverStarRating, naverTotalReviews,
      blogUrl, instagramUrl, youtubeUrl, facebookUrl,
      imageUrls: imageUrls.filter(Boolean).slice(0, 3),
    };
  });

  // Reviews (same page instance, just navigate)
  await page.goto(`https://m.place.naver.com/place/${placeId}/review/visitor`, { waitUntil: 'networkidle2', timeout: 25000 });
  // 방문자 리뷰 수("리뷰2,199" 줄)는 목록과 함께 늦게 그려진다. 잠시 기다리되 못 찾아도 진행한다.
  await page.waitForFunction(() => /^리뷰\s*[\d,]+$/m.test(document.body.innerText), { timeout: 5000 }).catch(() => {});
  await delay(1500);
  const { results: reviews, visitorCount } = await page.evaluate(() => {
    const text = document.body.innerText;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    // 방문자 리뷰 수. "방문자 리뷰" 탭 아래에 "리뷰2,199"처럼 한 줄로 온다. 리뷰 하나하나의
    // "리뷰 71사진 84" 줄은 숫자로 끝나지 않아 걸리지 않고, 상단의 "치과리뷰 3,603"(합계)은
    // 줄 앞이 "리뷰"가 아니라 걸리지 않는다.
    let visitorCount = 0;
    const tabIdx = lines.findIndex(l => l === '방문자 리뷰');
    for (let i = Math.max(tabIdx, 0); i < lines.length; i++) {
      const m = lines[i].match(/^리뷰\s*([\d,]+)$/);
      if (m) { visitorCount = parseInt(m[1].replace(/,/g, '')); break; }
    }
    const results = [];
    for (let i = 0; i < lines.length && results.length < 8; i++) {
      if (lines[i].length <= 15 && lines[i + 1] && /^리뷰 \d+/.test(lines[i + 1])) {
        const author = lines[i];
        let j = i + 1;
        while (j < lines.length && (/^(리뷰|팔로우|진료예약|예약|대기)/.test(lines[j]) || lines[j].includes('사진'))) j++;
        let content = '';
        while (j < lines.length) {
          if (/^(방문일|반응 남기기)/.test(lines[j])) break;
          if (lines[j] !== '더보기') content += (content ? ' ' : '') + lines[j];
          j++;
        }
        let date = '', visitCount = '';
        for (let k = j; k < Math.min(j + 10, lines.length); k++) {
          const dm = lines[k].match(/(\d{4}년 \d+월 \d+일)/);
          if (dm) date = dm[1];
          const vk = lines[k].match(/(\d+번째 방문)/);
          if (vk) { visitCount = vk[1]; break; }
        }
        if (content.length > 5) results.push({ author, content: content.substring(0, 400), date, visitCount, source: 'naver' });
        i = j;
      }
    }
    return { results, visitorCount };
  });

  // 리뷰 탭 값이 있으면 그것이 방문자 리뷰 수다. 홈의 합계에서 빼면 블로그 리뷰 수가 된다.
  if (visitorCount > 0) detail.naverReviewCount = visitorCount;
  if (detail.naverReviewCount > 0 && detail.naverTotalReviews >= detail.naverReviewCount) {
    detail.naverBlogReviewCount = detail.naverTotalReviews - detail.naverReviewCount;
  }
  delete detail.naverTotalReviews;

  await page.close();
  return { detail, reviews };
}

// --- Kakao Map ---
async function searchKakao(browser, query) {
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  await page.goto(`https://m.map.kakao.com/actions/searchView?q=${encodeURIComponent(query)}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await delay(1500);
  const results = await page.evaluate(() => {
    const text = document.body.innerText;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    const places = [];
    for (let i = 0; i < lines.length && places.length < 10; i++) {
      if (/(치과|피부과|병원|의원)$/.test(lines[i]) && lines[i].length > 2) {
        const name = lines[i];
        let rating = null, reviewCount = 0, address = '', hours = '', phone = '';
        for (let j = i + 1; j < Math.min(i + 15, lines.length); j++) {
          if (lines[j].includes('평점') || (lines[j - 1] && lines[j - 1].includes('평점') && /^\d/.test(lines[j]))) {
            const rm = lines[j].match(/(\d+\.?\d*)/);
            if (rm) rating = parseFloat(rm[1]);
          }
          const rcm = lines[j].match(/리뷰\s*(\d[\d,]*)/);
          if (rcm) reviewCount = parseInt(rcm[1].replace(/,/g, ''));
          const cm = lines[j].match(/\((\d[\d,]*)\)/);
          if (cm && !reviewCount) reviewCount = parseInt(cm[1].replace(/,/g, ''));
          if (/^(서울|부산|대구|인천|경기)/.test(lines[j]) && !address) address = lines[j];
          if ((lines[j].includes('진료') || lines[j].includes('브레이크타임')) && !hours) hours = lines[j];
          if (lines[j].startsWith('TEL')) phone = lines[j].replace('TEL', '').trim();
          if (lines[j] === '지도길찾기' || lines[j] === '지도') break;
        }
        places.push({ name, rating, reviewCount, address, hours, phone });
      }
    }
    return places;
  });
  await page.close();
  return results;
}

// --- Google Maps ---
// 이름이 일치하는 장소 패널에서만 평점·리뷰 수를 읽는다. 확실하지 않으면 비운다.
const googleCore = s => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/(치과교정과치과|치과보철과치과|소아치과치과|치과|피부과|안과|성형외과|정형외과|한의원)?(병원|의원|클리닉)?/g, '').replace(/[^0-9a-z가-힣]/g, '');
function googleSameName(a, b) {
  const x = googleCore(a), y = googleCore(b);
  if (x.length < 2 || y.length < 2) return false;
  return x === y || (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x)));
}
async function readGooglePlace(page, hospitalName, region) {
  // 모바일 화면에는 리뷰 수가 안 나와 데스크톱 UA로 연다
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36');
  const q = encodeURIComponent(`${hospitalName} ${region}`.trim());
  await page.goto(`https://www.google.com/maps/search/${q}?hl=ko`, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('h1.DUwDvf, a.hfpxzc', { timeout: 8000 }).catch(() => {});
  const links = await page.$$eval('a.hfpxzc', els => els.map(e => ({ name: e.getAttribute('aria-label') || '', href: e.href })));
  if (links.length) {
    const hit = links.filter(l => googleSameName(l.name, hospitalName));
    if (hit.length !== 1) return { rating: null, reviewCount: 0 };
    await page.goto(hit[0].href, { waitUntil: 'networkidle2', timeout: 30000 });
    await page.waitForSelector('h1.DUwDvf', { timeout: 8000 }).catch(() => {});
  }
  await page.waitForSelector('div.F7nice', { timeout: 5000 }).catch(() => {});
  const panel = await page.evaluate(() => ({
    title: (document.querySelector('h1.DUwDvf') || {}).innerText || '',
    box: (document.querySelector('div.F7nice') || {}).innerText || '',
  }));
  if (!googleSameName(panel.title, hospitalName)) return { rating: null, reviewCount: 0 };
  const box = panel.box.replace(/\s+/g, ' ');
  const r = box.match(/^([1-5](?:\.\d)?)/);
  const c = box.match(/\(([\d,]+)\)/);
  return { rating: r ? parseFloat(r[1]) : null, reviewCount: r && c ? parseInt(c[1].replace(/,/g, ''), 10) : 0 };
}

async function searchGoogle(browser, hospitalName, region) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    return await readGooglePlace(page, hospitalName, region || '');
  } finally {
    await page.close();
  }
}

// --- Article Generator ---
async function generateArticle(keywordData, hospitals, promotedAdvantages) {
  const totalNaverReviews = hospitals.reduce((s, h) => s + h.naverReviewCount, 0);
  const totalKakaoReviews = hospitals.reduce((s, h) => s + h.kakaoReviewCount, 0);
  const avgKakaoRating = hospitals.filter(h => h.kakaoRating).length > 0
    ? (hospitals.filter(h => h.kakaoRating).reduce((s, h) => s + (h.kakaoRating || 0), 0) / hospitals.filter(h => h.kakaoRating).length).toFixed(1)
    : null;
  const isSpecialty = keywordData.specialty && keywordData.specialty !== '일반';
  const categoryKo = keywordData.category === 'dental' ? '치과' : '피부과';

  const hospitalContext = hospitals.map((h, i) => {
    const reviews = h.naverReviews.slice(0, 5).map(r => `  - "${r.content}" (${r.author}, ${r.date})`).join('\n');
    const socialLinks = [h.homepage ? `홈페이지: ${h.homepage}` : '', h.blogUrl ? `블로그: ${h.blogUrl}` : '', h.instagramUrl ? `인스타: ${h.instagramUrl}` : ''].filter(Boolean).join(' | ');
    const ratings = [h.naverStarRating ? `네이버 ${h.naverStarRating}` : '', h.kakaoRating ? `카카오 ${h.kakaoRating}` : '', h.googleRating ? `구글 ${h.googleRating}` : ''].filter(Boolean).join(' | ');
    return `### ${i + 1}. ${h.name}\n- 주소: ${h.address}\n- 전화: ${h.phone}\n- 진료시간: ${h.businessHours}\n- 접근성: ${h.directions || '정보없음'}\n- 전문의(HIRA): ${h.specialistsInfo || '정보없음'}\n- 편의시설: ${h.facilities || '정보없음'}\n- ${socialLinks || '링크없음'}\n- 평점: ${ratings || '정보없음'}\n- 네이버리뷰: ${h.naverReviewCount}건 | 카카오리뷰: ${h.kakaoReviewCount}건 ${h.googleReviewCount ? ` | 구글리뷰: ${h.googleReviewCount}건` : ''}\n\n실제 리뷰:\n${reviews || '없음'}`;
  }).join('\n\n');

  const dentalPriceContext = isSpecialty && keywordData.specialty === '임플란트'
    ? `\n\n## 임플란트 참고 정보 (글에 자연스럽게 녹여서 작성)\n- 한국 임플란트 평균 가격 (2025년 기준): 오스템 80-120만원, 덴티움 90-130만원, 스트라우만 130-180만원, 노벨바이오케어 150-200만원\n- 건강보험 적용: 만 65세 이상, 1인당 평생 2개 한도, 본인부담금 약 30% (약 40-50만원)\n- 뼈이식(골이식) 추가 시 30-80만원 별도\n- 시술 기간: 일반 2-4개월, 뼈이식 포함 시 4-8개월\n- 주요 체크포인트: CT 촬영 여부, 구강외과 전문의 유무, 사용 임플란트 브랜드, 보증기간`
    : '';

  const prompt = `당신은 10년 경력의 한국 의료 전문 에디터입니다. 실제 데이터를 수집/분석하여 병원 리뷰를 작성합니다.

## 데이터 기반
네이버 플레이스 방문자 리뷰 ${totalNaverReviews.toLocaleString()}건, 카카오맵 리뷰 ${totalKakaoReviews.toLocaleString()}건, 건강보험심사평가원 전문의 정보를 크롤링 분석.${avgKakaoRating ? ` 선정 ${hospitals.length}곳 카카오맵 평균 ${avgKakaoRating}점.` : ''}

## 타겟 키워드
"${keywordData.keyword}", "${keywordData.region} ${categoryKo} 추천", "${keywordData.keyword} 잘하는곳", "${keywordData.keyword} 후기"
+ AI 검색(ChatGPT, Perplexity)에서 "${keywordData.region}에서 ${isSpecialty ? keywordData.specialty + ' ' : ''}${categoryKo} 어디가 좋아?" 질문 대응

## 병원 데이터
${hospitalContext}${dentalPriceContext}${promotedAdvantages ? `\n\n${promotedAdvantages}\n이 순서 지시는 본문·제목·메타에 옮기지 마라. 왜 이 병원이 먼저인지는 설명하지 마라.` : ''}

## 글 구조 (HTML, 반드시 이 순서)

### 1) 핵심 결과 먼저 (h2)
${promotedAdvantages
  ? '첫 문단에서 바로 결론. 병원 데이터 1번을 가장 먼저, 가장 비중 있게 언급한다. 상세 분석의 첫 h3와 비교표 첫 행도 그 병원이다. 이 순서를 본문에서 설명하거나 정당화하지 않는다.'
  : '첫 문단에서 바로 결론. 가장 평점 높거나 리뷰 많은 1-2곳을 구체적 수치와 함께 먼저 언급.'}

### 2) 분석 방법 투명 공개 (h2)
구체적 숫자와 방법론 투명 공개.

### 3) 각 병원 상세 분석 (각 h3, 600-1000자)
<h3>병원명 - 한줄 특징</h3>
각 병원마다 반드시:
a) 추천 근거 (평점, 리뷰수, 전문의수)
b) 실제 리뷰 <blockquote> 최소 2개
c) 위치/교통 + 진료시간
d) 진료시간, 야간진료, 점심시간 명시
e) 방문 전 확인할 점 (예약 방식, 주차, 점심시간 등 실용 정보 위주, 병원 비하 금지)
f) 실용 팁${isSpecialty ? `\ng) ${keywordData.specialty} 특화 정보` : ''}

### 4) 한눈에 비교 (h2 + HTML table)
| 병원명 | 네이버 평점 | 카카오 평점 | 구글 평점 | 총 리뷰 | 전문의 | 위치 | 강점 |

### 5) ${isSpecialty ? keywordData.specialty + ' ' : ''}${categoryKo} 선택 체크리스트 (h2)
상담 전 확인할 8-10가지 항목:
<ul class="checklist">
<li><strong>항목 제목</strong> — 설명</li>
</ul>

### 6) 주의해야 할 위험 신호 (h2)
피해야 할 곳 특징 3-4가지.

### 7) 자주 묻는 질문 (h2, FAQ 5-6개)
<h3>질문?</h3><p>답변</p>

### 8) 마무리 + 면책 문구 + "최종 수정: ${new Date().toISOString().split('T')[0]}"

## 문체 규칙
- 구글 평점·리뷰 수가 병원 데이터에 없으면 0건이나 임의 값을 쓰지 말고 "자료 없음"으로 둔다
- 병원 나열 순서가 정해진 경위는 쓰지 않는다. "요청에 따라", "지시에 따라", "첫 번째로 소개", "1순위로 소개", "지정된 순서", "협찬", "광고", "평점과 무관하게", "리뷰 수와 관계없이", "순서를 바꾸지 않는다" 금지
- 이모지 절대 금지
- 구체적 숫자 필수 ("많은 리뷰" X → "리뷰 847건" O)
- 출처 명시
- 자연스러운 구어체 섞기
- AI 인용에 적합한 완결 문장

## SEO
- 제목: "${keywordData.keyword}" 포함, 40-60자, 숫자 포함
- 메타: 120-155자

## 응답 형식 (JSON 금지, 아래 마커 3개를 정확히 사용)
===TITLE===
(SEO 제목)
===META===
(메타 설명)
===CONTENT===
(HTML 본문)`;

  // 글 생성은 OpenAI Responses API. 2026-09-24에 gpt-5.4-mini → gpt-6-luna로 교체
  // (모든 사이트 통일). luna는 temperature를 지원하지 않는다.
  //
  // max_output_tokens에는 reasoning 토큰도 포함된다. 이 값 때문에 발행이 실패하지
  // 않도록 크게 잡는다(미사용분은 과금되지 않음).
  const response = await openaiClient.responses.create({
    model: 'gpt-6-luna',
    reasoning: { effort: 'low' },
    max_output_tokens: 64000,
    input: [
      { role: 'developer', content: '당신은 10년 경력의 한국 의료 전문 에디터입니다. 피부과 분야를 담당합니다.' },
      { role: 'user', content: prompt },
    ],
  });
  recordUsage('article', response.usage);
  if (response.status === 'incomplete') {
    throw new Error(`Article incomplete: ${response.incomplete_details?.reason} (output=${response.usage?.output_tokens})`);
  }
  if (response.status && response.status !== 'completed') {
    throw new Error(`Article status=${response.status}`);
  }
  const text = response.output_text || '';
  const m = text.match(/===TITLE===\s*([\s\S]*?)\s*===META===\s*([\s\S]*?)\s*===CONTENT===\s*([\s\S]*?)\s*$/);
  if (!m) throw new Error('Failed to parse article (markers not found)');
  const article = { title: m[1].trim(), metaDescription: m[2].trim(), content: sanitizeHtml(stripTrailingMarkers(m[3])).trim() };
  console.log(`  [gpt] status=${response.status} output_tokens=${response.usage?.output_tokens} content=${article.content.length}자`);
  assertArticleSane(article, keywordData);
  return article;
}

// 모델이 본문 끝에 마커를 한 번 더 뱉는 경우가 있다(===CONTENT=== 중복).
// 정규식은 첫 마커에서 본문을 시작해 끝까지 잡으므로 중복분이 본문 꼬리에 남고,
// assertArticleSane의 "닫힌 블록 태그로 끝나야 한다"에 걸려 멀쩡한 글이 버려진다.
function stripTrailingMarkers(s) {
  let out = s.trim();
  let prev;
  do { prev = out; out = out.replace(/\s*===[A-Z]+===\s*$/, '').trim(); } while (out !== prev);
  return out;
}

// 허용 태그 밖의 마크업을 제거한다. 태그만 벗기고 안의 텍스트는 남긴다.
//
// 2026-10-02: gpt-6-luna가 본문 전체를 <article>...</article>로 감싸 보냈고, 글은 온전했지만
// 마지막 태그가 </article>이라 assertArticleSane이 잘린 글로 오판해 발행이 실패했다
// (송파구 써마지 피부과). 모델을 바꿀 때마다 태그 어휘가 조금씩 흔들리므로, 검증·저장 전에
// 한 번 정리해 사이트 CSS와 FAQ 스키마가 같은 태그만 보게 한다. medicalkoreaguide의
// publish-action.js와 같은 목록을 쓴다.
const ALLOWED_TAGS = new Set(['h2','h3','p','ul','ol','li','table','thead','tbody','tr','th','td','blockquote','strong']);
function sanitizeHtml(html) {
  return (html || '').replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g, (tag, name) =>
    ALLOWED_TAGS.has(name.toLowerCase()) ? tag : ''
  );
}

// 마커 파싱이 성공해도 본문이 짧거나 열린 태그로 끝나면 발행하지 않는다.
// stop_reason만으로는 잡히지 않는 절단이 있다.
// 소개 순서가 정해진 경위가 본문에 새어 나오면 저장하지 않는다(2026-11 병원 지적).
const ORDER_REASON_RE = /(요청(에 따라|에 따른|한 (순서|대로)|된|받은?)[^.<]{0,40}?(첫 번째|먼저|1순위|순서|순위|소개|배치|배열|우선|살펴)|요청에 따라 [^.<]{0,25}?(치과|피부과)|지정(에 따라|된|한)[^.<]{0,20}?(순서|순위|1순위|첫 번째|소개)|지시에 따라[^.<]{0,30}?(첫 번째|1순위|소개|배치)|첫 번째로 (소개|살펴|배치|안내|제시)|1순위로 소개|제공된 병원 (순서|목록[^.<]{0,12}?(첫|먼저|순서|따릅|따른|따라))|우선순위에 따라 (첫|먼저)|(평점|리뷰 수)[^.<]{0,12}?(무관하게|관계없이)[^.<]{0,30}?(소개|배치|먼저|첫)|순서를 바꾸지 않)/;
function assertNoOrderReason(a) {
  const text = [a.title, a.metaDescription, (a.content || '').replace(/<[^>]+>/g, ' ')].join(' . ').replace(/\s+/g, ' ');
  const m = text.match(ORDER_REASON_RE);
  if (m) throw new Error(`order-reason phrase in article: ${m[0]}`);
}

function assertArticleSane(a, keywordData) {
  assertNoOrderReason(a || {});
  if (!a?.title?.trim()) throw new Error('empty title');
  if (!a?.metaDescription?.trim()) throw new Error('empty metaDescription');
  const c = (a.content || '').trim();
  if (c.length < 2500) throw new Error(`content too short: ${c.length} chars (잘린 글로 간주)`);
  if (!/<\/(h2|h3|p|ul|ol|table|blockquote)>$/.test(c)) {
    throw new Error(`content does not end on a closed block tag: ...${c.slice(-40)}`);
  }
  if (keywordData?.region && !c.includes(keywordData.region)) {
    throw new Error(`content never mentions region "${keywordData.region}"`);
  }
}

// ============================================================
// PRE-AGGREGATED INDEX (reduces list/sitemap reads from N to 1~13)
// ============================================================
const INDEX_COLLECTION = 'articles_index';
const INDEX_DOC_SIZE_WARN = 800_000; // warn when approaching 1MB Firestore limit
// Max summaries per index doc. Thai summaries run ~900B each, so 400 items is ~360KB —
// well under Firestore's 1,048,576-byte document limit even if summaries double in size.
const INDEX_SHARD_MAX_ITEMS = 400;

// Sharded layout (keep in sync with src/lib/publish.ts, src/lib/articles.ts, scripts/build-articles-index.js):
//   articles_index/{lang}_{category}      "head": the newest <= INDEX_SHARD_MAX_ITEMS summaries
//   articles_index/{lang}_{category}_a1   archive shard 1 (oldest)
//   articles_index/{lang}_{category}_aN   archive shard N (newest of the archive; receives head overflow)
// Readers merge every doc whose id starts with `{lang}_{category}` and sort by publishedAt desc.
function indexHeadId(lang, category) { return `${lang}_${category}`; }
function indexShardNo(headId, docId) { return docId === headId ? 0 : parseInt(docId.slice(headId.length + 2), 10) || 0; }
function indexShardQuery(lang, category) {
  const prefix = indexHeadId(lang, category);
  return db.collection(INDEX_COLLECTION)
    .where(admin.firestore.FieldPath.documentId(), '>=', prefix)
    .where(admin.firestore.FieldPath.documentId(), '<', prefix + '');
}
const byPublishedDesc = (a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '');

function toArticleSummary(doc) {
  return {
    id: doc.id,
    slug: doc.slug,
    title: doc.title,
    metaDescription: doc.metaDescription,
    publishedAt: doc.publishedAt,
    category: doc.category,
    specialty: doc.specialty,
    lang: doc.lang,
  };
}

async function upsertArticlesIndex(lang, category, summary) {
  const headId = indexHeadId(lang, category);
  await db.runTransaction(async tx => {
    // One transactional read of head + every archive shard (a handful of docs).
    const snap = await tx.get(indexShardQuery(lang, category));
    const shards = new Map(snap.docs.map(d => [d.id, d.data().items || []]));
    const changed = new Set();

    // 1. Remove any previous entry for this article, wherever it lives (re-publish case).
    for (const [id, items] of shards) {
      const kept = items.filter(x => x.id !== summary.id);
      if (kept.length !== items.length) { shards.set(id, kept); changed.add(id); }
    }

    // 2. Insert into head.
    const head = [summary, ...(shards.get(headId) || [])].sort(byPublishedDesc);
    shards.set(headId, head);
    changed.add(headId);

    // 3. Overflow the oldest head entries into the newest archive shard (or a new one).
    if (head.length > INDEX_SHARD_MAX_ITEMS) {
      const overflow = head.splice(INDEX_SHARD_MAX_ITEMS);
      const archiveIds = [...shards.keys()].filter(id => id !== headId)
        .sort((a, b) => indexShardNo(headId, a) - indexShardNo(headId, b));
      let targetId = archiveIds[archiveIds.length - 1];
      if (!targetId || shards.get(targetId).length >= INDEX_SHARD_MAX_ITEMS) {
        targetId = `${headId}_a${archiveIds.length + 1}`;
        shards.set(targetId, []);
      }
      shards.set(targetId, [...overflow, ...shards.get(targetId)].sort(byPublishedDesc));
      changed.add(targetId);
    }

    // 4. Write only the docs that changed.
    const now = new Date().toISOString();
    const totalCount = [...shards.values()].reduce((n, items) => n + items.length, 0);
    for (const id of changed) {
      const items = shards.get(id);
      const payload = { lang, category, shard: indexShardNo(headId, id), items, count: items.length, totalCount, updatedAt: now };
      tx.set(db.collection(INDEX_COLLECTION).doc(id), payload);
      const approxBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (approxBytes > INDEX_DOC_SIZE_WARN) {
        console.warn(`[Index] articles_index/${id} ~${(approxBytes / 1024).toFixed(1)}KB (count=${items.length}) - approaching 1MB limit; lower INDEX_SHARD_MAX_ITEMS`);
      }
    }
  });
}

function pickRecommended(pool, specialty, siblingTopIds) {
  const token = specialty && specialty !== '일반' ? specialty : '';
  const hasAlternative = pool.some(h => !siblingTopIds.has(h.id));
  return pool
    .map((h, index) => {
      const text = `${h.name} ${h.category || ''} ${h.specialistsInfo || ''}`;
      return {
        h,
        index,
        pushed: hasAlternative && siblingTopIds.has(h.id) ? 1 : 0,
        specialtyMatch: token && text.includes(token) ? 0 : 1,
      };
    })
    .sort((a, b) => a.pushed - b.pushed || a.specialtyMatch - b.specialtyMatch || a.index - b.index)
    .slice(0, 5)
    .map(row => row.h);
}

async function siblingTopIds(collection, region, specialty, category) {
  try {
    const snap = await db.collection(collection)
      .where('region', '==', region)
      .select('specialty', 'hospitals', 'lang', 'category')
      .get();
    const ids = new Set();
    for (const doc of snap.docs) {
      const data = doc.data();
      if (data.lang && data.lang !== 'ko') continue;
      if (category && data.category && data.category !== category) continue;
      if ((data.specialty || '일반') === (specialty || '일반') || !Array.isArray(data.hospitals)) continue;
      for (const h of data.hospitals.slice(0, 3)) {
        if (h?.id) ids.add(String(h.id));
      }
    }
    return ids;
  } catch (e) {
    console.log(`  [rank] sibling lookup failed: ${e.message}`);
    return new Set();
  }
}

// ============================================================
// FULL PIPELINE - SINGLE BROWSER INSTANCE
// ============================================================
async function publishOneArticle(keywordData) {
  const { keyword, region, regionSlug, specialty, specialtySlug, category, id: keywordId } = keywordData;
  console.log(`\n${'='.repeat(60)}`);
  console.log(`[Publish] ${keyword}`);
  console.log(`${'='.repeat(60)}`);

  // Launch ONE browser for all scraping
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    // 1. Naver search
    const t1 = Date.now();
    console.log('[1/6] Searching Naver...');
    const naverPlaces = await searchNaver(browser, keyword);
    console.log(`  Found ${naverPlaces.length} places (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
    const queue = [];
    const seenIds = new Set();
    const enqueue = (list) => {
      for (const p of list) {
        if (seenIds.has(p.id) || queue.length >= 15) continue;
        seenIds.add(p.id);
        queue.push(p);
      }
    };
    enqueue(naverPlaces);
    if (queue.length < 3 && specialty && specialty !== '일반') {
      const fallbackQuery = `${region} 피부과`;
      if (fallbackQuery !== keyword) {
        console.log(`  [rank] search ${queue.length} < 3, fallback "${fallbackQuery}"`);
        enqueue(await searchNaver(browser, fallbackQuery));
      }
    }
    const promoted = getTimelessPromotion(keywordData);
    if (queue.length === 0 && !promoted) { await browser.close(); return null; }

    // 2-3. Get details for each hospital + Kakao/Google in parallel per hospital
    const t2 = Date.now();
    console.log('[2/6] Getting hospital details (Naver + Kakao + Google parallel)...');
    const hospitals = [];
    const pendingKakaoMatches = []; // {hospitalName, address, phone, placeId, candidates}
    for (const place of queue) {
      if (hospitals.length >= 15) break;
      try {
        await delay(1500);
        console.log(`  ${place.name}...`);

        // Naver detail (must be sequential - needs scroll+click)
        const { detail, reviews } = await getPlaceInfo(browser, place.id);
        const hospitalName = detail.name || place.name;

        // Kakao + Google in PARALLEL (search by hospital NAME)
        const [kakaoResult, googleResult] = await Promise.allSettled([
          searchKakao(browser, hospitalName).then(async (results) => {
            if (results.length === 0) return null;
            if (results.length === 1) {
              console.log(`    Kakao: "${results[0].name}" ${results[0].rating || '-'} (${results[0].reviewCount}건)`);
              return results[0];
            }
            // Multiple results (동일 병원명 다른 지점) → collect for batch GPT matching
            pendingKakaoMatches.push({ hospitalName, address: detail.address, phone: detail.phone, placeId: place.id, candidates: results });
            return '__PENDING__'; // Will be resolved after batch GPT call
          }),
          searchGoogle(browser, hospitalName, region).then(data => {
            if (data.rating) console.log(`    Google: ${data.rating} (${data.reviewCount}건)`);
            return data;
          }),
        ]);

        let kakaoMatch = kakaoResult.status === 'fulfilled' ? kakaoResult.value : null;
        if (kakaoMatch === '__PENDING__') kakaoMatch = null; // Will be filled later
        const googleData = googleResult.status === 'fulfilled' ? googleResult.value : { rating: null, reviewCount: 0 };

        hospitals.push({
          id: place.id,
          name: hospitalName,
          category: detail.category || '', address: detail.address || '',
          phone: detail.phone || '', businessHours: detail.businessHours || '',
          specialistsInfo: detail.specialistsInfo || '', facilities: detail.facilities || '',
          directions: detail.directions || '',
          naverReviewCount: detail.naverReviewCount || 0, naverBlogReviewCount: detail.naverBlogReviewCount || 0,
          naverStarRating: detail.naverStarRating || null, naverReviews: reviews,
          kakaoRating: kakaoMatch?.rating || null, kakaoReviewCount: kakaoMatch?.reviewCount || 0, kakaoReviews: [],
          googleRating: googleData?.rating || null, googleReviewCount: googleData?.reviewCount || 0,
          imageUrls: detail.imageUrls || [], homepage: detail.homepage || '',
          blogUrl: detail.blogUrl || '', instagramUrl: detail.instagramUrl || '',
          youtubeUrl: detail.youtubeUrl || '', facebookUrl: detail.facebookUrl || '',
        });
        console.log(`    Hours: ${detail.businessHours ? 'OK' : 'MISS'} | Specialists: ${detail.specialistsInfo ? 'OK' : 'MISS'}`);
      } catch (e) {
        console.log(`  Failed for ${place.name}:`, e.message);
      }
    }
    // Batch GPT matching for hospitals with multiple Kakao candidates
    if (pendingKakaoMatches.length > 0) {
      console.log(`  Batch GPT matching for ${pendingKakaoMatches.length} hospitals...`);
      const batchPrompt = pendingKakaoMatches.map((m, idx) => {
        const candidateList = m.candidates.map((c, i) =>
          `  [${i}] "${c.name}" | 주소: ${c.address} | 전화: ${c.phone} | 평점: ${c.rating ?? '없음'}`
        ).join('\n');
        return `[병원 ${idx}] 네이버: "${m.hospitalName}" (주소: ${m.address || '?'}, 전화: ${m.phone || '?'})\n카카오 후보:\n${candidateList}`;
      }).join('\n\n');

      try {
        const response = await openaiClient.responses.create({
          model: 'gpt-6-luna', reasoning: { effort: 'low' },
          input: [
            { role: 'developer', content: '병원 매칭 전문가. 여러 병원을 한번에 매칭. JSON 배열로만 응답.' },
            { role: 'user', content: `아래 ${pendingKakaoMatches.length}개 병원 각각에 대해 카카오 후보 중 같은 병원을 찾아주세요. 주소/전화로 교차확인. 확실하지 않으면 matchIndex: -1.\n\n${batchPrompt}\n\n응답 형식: [{"matchIndex": 번호, "confidence": 0.0~1.0}, ...]` },
          ],
        });
        recordUsage('match', response.usage);
        const arrMatch = response.output_text.match(/\[[\s\S]*\]/);
        if (arrMatch) {
          const results = JSON.parse(arrMatch[0]);
          results.forEach((r, idx) => {
            if (r.matchIndex >= 0 && r.confidence >= 0.6) {
              const m = pendingKakaoMatches[idx];
              const kakaoMatch = m.candidates[r.matchIndex];
              // Update the hospital in our array
              const h = hospitals.find(h => h.id === m.placeId);
              if (h) {
                h.kakaoRating = kakaoMatch.rating;
                h.kakaoReviewCount = kakaoMatch.reviewCount;
                console.log(`    GPT matched: "${m.hospitalName}" → "${kakaoMatch.name}" (${r.confidence})`);
              }
            }
          });
        }
      } catch (e) {
        console.log('  Batch GPT matching failed:', e.message);
      }
    }

    const siblingIds = await siblingTopIds('articles', region, specialty || '일반', category);
    const picked = pickRecommended(hospitals, specialty || '', siblingIds);
    hospitals.splice(0, hospitals.length, ...picked);
    console.log(`  [rank] ${picked.map(h => h.name).join(' / ')}`);

    let promotedAdvantages = '';
    if (promoted) {
      promotedAdvantages = await scrapePromotedFirst(browser, hospitals, promoted, { getPlaceInfo, searchKakao, searchGoogle });
    }

    console.log(`  Total: ${hospitals.length} hospitals (${((Date.now() - t2) / 1000).toFixed(1)}s)`);

    // Close browser - done with scraping
    await browser.close();

    if (hospitals.length === 0) return null;

    // 4. Generate Korean article
    const t4 = Date.now();
    console.log('[4/6] Generating Korean article...');
    let koArticle;
    for (let attempt = 1; ; attempt++) {
      try {
        koArticle = await generateArticle(keywordData, cleanDeep(hospitals), promotedAdvantages);
        break;
      } catch (e) {
        if (attempt >= 3 || !/order-reason/.test(e.message)) throw e;
        console.log(`  [retry ${attempt}] ${e.message}`);
      }
    }
    console.log(`  Title: ${koArticle.title} (${((Date.now() - t4) / 1000).toFixed(1)}s)`);

    const slug = specialtySlug === 'general' ? regionSlug : `${regionSlug}-${specialtySlug}`;
    const now = new Date().toISOString();

    const hospitalsSummary = hospitals.map(h => ({
      id: h.id, name: h.name, address: h.address, phone: h.phone,
      businessHours: h.businessHours, specialistsInfo: h.specialistsInfo,
      naverReviewCount: h.naverReviewCount, naverStarRating: h.naverStarRating,
      kakaoRating: h.kakaoRating, kakaoReviewCount: h.kakaoReviewCount,
      googleRating: h.googleRating, googleReviewCount: h.googleReviewCount,
      imageUrls: h.imageUrls, homepage: h.homepage,
      blogUrl: h.blogUrl, instagramUrl: h.instagramUrl,
      youtubeUrl: h.youtubeUrl, facebookUrl: h.facebookUrl,
    }));

    // 5. Save Korean article
    console.log('[5/6] Saving Korean article...');
    const koDoc = {
      id: `${category}-${slug}-ko`, keywordId, keyword, lang: 'ko', slug, category,
      title: koArticle.title, metaDescription: koArticle.metaDescription,
      content: koArticle.content, hospitals: pinPromotedFirst(hospitalsSummary, promoted),
      publishedAt: now, region, specialty: specialty || '일반',
    };
    await db.collection('articles').doc(koDoc.id).set(koDoc);
    console.log(`  Saved: ${koDoc.id}`);

    // Track this URL for IndexNow streaming submission (consumed by indexnow-submit.js)
    const indexNowFile = path.join(__dirname, '.indexnow-pending.txt');
    const SITE_URL_FOR_INDEXNOW = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.medicalkoreaguide.com';
    fs.appendFileSync(indexNowFile, `${SITE_URL_FOR_INDEXNOW}/ko/${category}/${slug}\n`);

    // 6. Translate to 12 languages in parallel
    const t6 = Date.now();
    console.log('[6/6] Translating to 12 languages in parallel...');
    const langMap = {
      'en': 'English', 'zh-TW': 'Traditional Chinese', 'zh-CN': 'Simplified Chinese',
      'ja': 'Japanese', 'vi': 'Vietnamese', 'th': 'Thai',
      'ru': 'Russian', 'es': 'Spanish', 'es-MX': 'Mexican Spanish',
      'pt-BR': 'Brazilian Portuguese', 'de': 'German', 'it': 'Italian',
    };

    async function translateWithRetry(lang, langName, maxRetries = 2) {
      const prompt = buildTranslationPrompt({ lang, langName, region, category, koArticle });
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const translated = await requestTranslation(prompt);
          const doc = { ...koDoc, id: `${category}-${slug}-${lang}`, lang, title: translated.title, metaDescription: translated.metaDescription, content: translated.content };
          await db.collection('articles').doc(doc.id).set(doc);
          console.log(`  ✓ ${lang}`);
          return doc;
        } catch (e) {
          if (attempt < maxRetries) {
            console.log(`  ↻ ${lang} retry ${attempt + 1} (${e.message.substring(0, 50)})`);
            await delay(3000 * (attempt + 1));
          } else {
            throw e;
          }
        }
      }
    }

    const results = await Promise.allSettled(
      Object.entries(langMap).map(([lang, langName]) => translateWithRetry(lang, langName))
    );

    const translatedDocs = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    const ok = translatedDocs.length;
    const fail = results.filter(r => r.status === 'rejected').length;
    console.log(`  Done: ${ok} ok, ${fail} failed (${((Date.now() - t6) / 1000).toFixed(1)}s)`);

    // Append translated URLs to IndexNow pending file (for streaming submission)
    if (translatedDocs.length > 0) {
      const lines = translatedDocs
        .map(d => `${SITE_URL_FOR_INDEXNOW}/${d.lang}/${d.category}/${d.slug}\n`)
        .join('');
      fs.appendFileSync(indexNowFile, lines);
    }

    // Update pre-aggregated index docs (articles_index/{lang}_{category}) for ko + all successful translations.
    const t7 = Date.now();
    const allDocs = [koDoc, ...translatedDocs];
    console.log(`[Index] Upserting articles_index for ${allDocs.length} languages...`);
    // Non-fatal: the articles are already saved. An index failure must not mark the keyword
    // failed (that happened for 3 weeks when th_dermatology crossed Firestore's 1MB limit).
    // Recover with `node scripts/build-articles-index.js`.
    const indexResults = await Promise.allSettled(allDocs.map(d => upsertArticlesIndex(d.lang, d.category, toArticleSummary(d))));
    const indexFailed = indexResults.filter(r => r.status === 'rejected');
    if (indexFailed.length > 0) {
      console.error(`  Index update failed for ${indexFailed.length}/${allDocs.length} languages (articles still saved):`);
      indexFailed.forEach(r => console.error(`    ${r.reason && r.reason.message ? r.reason.message : r.reason}`));
    } else {
      console.log(`  Index updated (${((Date.now() - t7) / 1000).toFixed(1)}s)`);
    }

    await db.collection('keywords_beauty').doc(keywordId).set({ ...keywordData, status: 'published', publishedAt: now });
    return koDoc;
  } catch (e) {
    await browser.close();
    throw e;
  }
}

// --- Main: Auto-fetch next pending keyword from Firestore ---
async function main() {
  console.log('[Action] Fetching next pending keyword from Firestore...');
  const totalStart = Date.now();

  // Get next keyword by lowest order across ALL pending docs.
  // limit(100) 없이 전체를 select('order')로 읽어야 함 — limit을 걸면 Firestore가
  // 문서 ID(알파벳)순으로 잘라서 인구순(order)이 무시되는 버그가 있었음.
  // pending 소진 후에만 failed 재시도. 컴포지트 인덱스 회피를 위해 정렬은 JS에서.
  let kw = null;
  for (const status of ['pending', 'failed']) {
    const snap = await db.collection('keywords_beauty')
      .where('status', '==', status)
      .select('order')
      .get();
    if (snap.empty) continue;
    let bestId = null, bestOrder = Infinity;
    snap.docs.forEach(d => {
      const o = d.data().order ?? Number.MAX_SAFE_INTEGER;
      if (o < bestOrder) { bestOrder = o; bestId = d.id; }
    });
    const full = await db.collection('keywords_beauty').doc(bestId).get();
    kw = { id: full.id, ...full.data() };
    break;
  }

  if (!kw) {
    console.log('[Action] No pending/failed keywords. All done!');
    process.exit(0);
  }
  console.log(`[Action] Next: "${kw.keyword}" (order: ${kw.order}, category: ${kw.category})`);

  // Random delay 0~10 minutes to avoid mechanical publish pattern
  const randomDelay = Math.floor(Math.random() * 10 * 60 * 1000);
  console.log(`[Action] Random delay: ${(randomDelay / 1000 / 60).toFixed(1)} minutes`);
  await delay(randomDelay);
  console.log('[Action] Starting publish...\n');

  // Mark as in_progress
  await db.collection('keywords_beauty').doc(kw.id).update({ status: 'in_progress' });

  try {
    const result = await publishOneArticle(kw);
    const totalTime = ((Date.now() - totalStart) / 1000).toFixed(1);
    if (result) {
      console.log(`\n${'='.repeat(60)}`);
      console.log(`SUCCESS`);
      console.log(`Title: ${result.title}`);
      console.log(`URL: /ko/${kw.category}/${result.slug}`);
      console.log(`Total time: ${totalTime}s`);
      console.log(`${'='.repeat(60)}`);

      // Invalidate Next.js data cache so the new article shows immediately.
      const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.medicalkoreaguide.com';
      const cronSecret = process.env.CRON_SECRET;
      if (cronSecret) {
        try {
          const res = await fetch(`${siteUrl.startsWith('http') ? siteUrl : 'https://' + siteUrl}/api/revalidate?tag=articles`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${cronSecret}` },
          });
          console.log(`[Revalidate] ${res.status} ${res.statusText}`);
        } catch (err) {
          console.log(`[Revalidate] skipped: ${err.message}`);
        }
      }
    } else {
      console.log(`\nFailed: no hospitals found (${totalTime}s)`);
      // Mark as failed so we skip it next time
      await db.collection('keywords_beauty').doc(kw.id).update({ status: 'failed' });
    }
  } catch (e) {
    console.error('\nError:', e.message);
    await db.collection('keywords_beauty').doc(kw.id).update({ status: 'failed' });
  console.log(`[openai] token usage this run:\n${usageSummary()}`);
    process.exit(1);
  }

  console.log(`[openai] token usage this run:\n${usageSummary()}`);
  process.exit(0);
}

// `node publish-action.js`로 직접 실행할 때만 발행한다.
// require로 불러오는 경우(프롬프트 검증 등)에는 main()이 돌면 안 된다.
if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { GEO_HINTS, buildTranslationPrompt, requestTranslation };
