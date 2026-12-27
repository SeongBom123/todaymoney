// 워드프레스용 글 초안 생성. 사용법은 README의 "워드프레스용 글 초안 만들기" 참고.
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { findUnverified, numbersIn } from "./verify.ts";

interface Topic { id: string; pillar: string; keyword: string; title: string; season: string }
interface Research { text: string; sources: string[]; unknownUrls: string[] }

const ROOT = path.resolve(import.meta.dirname, "..");
const DRAFTS = path.join(ROOT, "drafts");
const MODEL = "claude-opus-5-6";
const BETAS = ["server-side-fallback-2026-07-01"] as Anthropic.Beta.AnthropicBeta[];
// 하위 도메인도 포함됩니다.
const OFFICIAL = [
  "nts.go.kr", "hometax.go.kr", "law.go.kr", "easylaw.go.kr", "gov.kr", "korea.kr", "moef.go.kr",
  "moel.go.kr", "work24.go.kr", "comwel.or.kr", "mohw.go.kr", "bokjiro.go.kr", "nhis.or.kr",
  "nps.or.kr", "fss.or.kr", "fsc.go.kr", "kdic.or.kr", "hf.go.kr", "kinfa.or.kr",
];
const URL_RE = /https?:\/\/[^\s<>()"'`\]]+/g;

const ArticleSchema = z.object({
  title: z.string().describe("핵심 검색어가 들어간 제목. 40자 이내"),
  description: z.string().describe("검색 결과에 보일 설명. 1~2문장"),
  body: z.string().describe("마크다운 본문. 소제목은 ##부터"),
  tags: z.array(z.string()).describe("태그 3~5개"),
});

const RESEARCH_SYSTEM = `당신은 한국 생활금융 블로그의 자료 조사원입니다. 정부·공공기관 사이트에서 글에 쓸 사실을 찾습니다.
- 사실마다 한 줄로 내용, 적용 시점(귀속연도나 시행일), 출처 URL을 적습니다. URL은 실제로 연 페이지의 주소만 그대로 적습니다.
- 금액·비율·기한은 원문 표기대로 적습니다. 검색 요약만 보지 말고 페이지를 열어 확인합니다.
- 기준이 여러 해에 걸쳐 다르면 가장 최근 기준을 찾고, 확인하지 못한 것은 "확인 못함"으로 적습니다. 기억으로 채우지 않습니다.`;

const WRITE_SYSTEM = `당신은 '직장인이 놓치기 쉬운 돈 찾기' 블로그의 필자입니다. 주어진 조사 자료만으로 한국어 글 초안을 씁니다.
- 첫 문단에서 검색한 사람의 질문에 바로 답합니다. 이어서 대상, 확인 방법, 신청 순서, 자주 하는 실수 중 필요한 것만 다룹니다.
- 숫자·기한·조건은 조사 자료에 있는 것만 표기 그대로 씁니다. 새로 계산하거나 예시 금액을 지어내지 않습니다. 개수를 셀 때는 "세 가지"처럼 한글로 씁니다.
- 자료에서 확인하지 못한 내용은 쓰지 않거나, 확인이 필요하다고 밝힙니다.
- 필자의 경험을 지어내지 않습니다. 직접 겪은 이야기, 화면 캡처, 계산 예시가 있으면 좋을 자리에는 [직접 추가: 무엇을 넣을지]를 한두 곳 남깁니다.
- 특정 금융상품이나 금융회사를 추천하지 않고, 수익이나 환급을 보장하는 표현을 쓰지 않습니다.
- 쉬운 존댓말로 쓰고, 과장된 제목, 뻔한 도입부, 같은 말 반복을 피합니다. 본문에 URL이나 출처 목록은 넣지 않습니다.`;

async function research(client: Anthropic, topic: Topic, today: string): Promise<Research> {
  const messages: Anthropic.Beta.BetaMessageParam[] = [{
    role: "user",
    content: `오늘은 ${today}입니다. 다음 글에 쓸 사실을 조사하세요.\n제목: ${topic.title}\n검색어: ${topic.keyword}`,
  }];
  const seen = new Set<string>();
  for (let turn = 0; turn < 5; turn++) {
    const res = await client.beta.messages.stream({
      model: MODEL,
      max_tokens: 32000,
      betas: BETAS,
      fallbacks: "default",
      output_config: { effort: "medium" },
      system: RESEARCH_SYSTEM,
      tools: [
        { type: "web_search_20260318", name: "web_search", max_uses: 6, allowed_domains: OFFICIAL },
        { type: "web_fetch_20260318", name: "web_fetch", max_uses: 6, allowed_domains: OFFICIAL, max_content_tokens: 20000 },
      ],
      messages,
    }).finalMessage();
    for (const b of res.content) {
      if (b.type === "web_search_tool_result" && Array.isArray(b.content)) b.content.forEach((r) => seen.add(r.url));
      if (b.type === "web_fetch_tool_result" && b.content.type === "web_fetch_result") seen.add(b.content.url);
    }
    if (res.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: res.content });
      continue;
    }
    if (res.stop_reason !== "end_turn") throw new Error(`조사 중단 (${res.stop_reason})`);
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    const urls = [...new Set((text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:*]+$/, "")))];
    const sources = urls.filter((u) => seen.has(u));
    if (sources.length === 0) throw new Error("공식 출처를 찾지 못했습니다");
    return { text, sources, unknownUrls: urls.filter((u) => !seen.has(u)) };
  }
  throw new Error("조사가 너무 길어져 중단했습니다");
}

async function write(client: Anthropic, topic: Topic, facts: Research, today: string) {
  const allowed = numbersIn(`${facts.text.replace(URL_RE, "")}\n${topic.title}\n${topic.keyword}\n${today}`);
  let feedback = "";
  for (let attempt = 1; ; attempt++) {
    const res = await client.beta.messages.stream({
      model: MODEL,
      max_tokens: 32000,
      betas: BETAS,
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(ArticleSchema) },
      system: WRITE_SYSTEM,
      messages: [{
        role: "user",
        content: `제목 후보: ${topic.title}\n핵심 검색어: ${topic.keyword}\n오늘: ${today}\n\n<조사자료>\n${facts.text}\n</조사자료>${feedback}`,
      }],
    }).finalMessage();
    if (res.stop_reason !== "end_turn" || !res.parsed_output) throw new Error(`글 작성 실패 (${res.stop_reason})`);
    const a = res.parsed_output;
    const bad = findUnverified([a.title, a.description, a.body].join("\n"), allowed);
    if (bad.length === 0 || attempt === 2) return { article: a, bad };
    feedback = `\n\n이전 초안에 조사 자료에 없는 숫자(${bad.join(", ")})가 있었습니다. 빼거나 자료의 숫자로 바꿔 쓰세요.`;
  }
}

function render(topic: Topic, facts: Research, out: Awaited<ReturnType<typeof write>>, today: string) {
  const { article: a, bad } = out;
  const warnings = [
    bad.length && `> ⚠️ 근거 없는 숫자: ${bad.join(", ")}`,
    facts.unknownUrls.length && `> ⚠️ 실제로 조회되지 않은 주소: ${facts.unknownUrls.join(" , ")}`,
  ].filter(Boolean);
  return [
    ["---", `title: ${JSON.stringify(a.title)}`, `description: ${JSON.stringify(a.description)}`,
      `category: ${JSON.stringify(topic.pillar)}`, `keyword: ${JSON.stringify(topic.keyword)}`,
      `tags: ${JSON.stringify(a.tags)}`, `season: ${JSON.stringify(topic.season)}`, `checkedOn: ${today}`, "status: draft", "---"].join("\n"),
    ...warnings,
    a.body.trim(),
    `## 출처\n\n${facts.sources.map((u) => `- <${u}>`).join("\n")}\n\n확인일: ${today}\n\nAI로 초안을 만들고 사람이 검토해 발행한 글입니다. 일반적인 정보이며 개별 상황에 대한 세무·금융 자문이 아닙니다. 제도가 바뀔 수 있으니 신청 전에 공식 기관에서 확인하세요.`,
    `<!-- 여기부터 발행 전에 지우세요 -->`,
    `## 발행 전 확인\n\n- [ ] 금액·기한·조건을 출처에서 직접 확인\n- [ ] [직접 추가] 자리에 내 경험·캡처·계산 넣기\n- [ ] 어색한 문장 고치기`,
    `## 조사 자료\n\n${facts.text}`,
  ].join("\n\n") + "\n";
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const topics: Topic[] = JSON.parse(fs.readFileSync(path.join(ROOT, "data/topics.json"), "utf8"));
  const file = (t: Topic) => path.join(DRAFTS, `${t.id}.md`);

  if (args.includes("--list")) {
    for (const t of topics) console.log(`${fs.existsSync(file(t)) ? "✓" : "·"} ${t.id}  [${t.pillar}] ${t.title} (${t.season})`);
    return;
  }
  const count = Number(opt("count") || 1);
  if (!Number.isInteger(count) || count < 1 || count > 5) throw new Error("--count는 1~5 사이여야 합니다");
  const id = opt("id");
  if (id && !topics.some((t) => t.id === id)) throw new Error(`없는 글감입니다: ${id}`);
  const picked = topics.filter((t) => (id ? t.id === id : true) && !fs.existsSync(file(t))).slice(0, count);
  if (picked.length === 0) return console.log("새로 쓸 글감이 없습니다. 다시 쓰려면 drafts/의 파일을 지우세요.");
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY가 필요합니다 (.env.example 참고)");

  const client = new Anthropic();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
  fs.mkdirSync(DRAFTS, { recursive: true });
  let failed = 0;
  for (const t of picked) {
    console.log(`▶ ${t.title}`);
    try {
      const facts = await research(client, t, today);
      const out = await write(client, t, facts, today);
      fs.writeFileSync(file(t), render(t, facts, out, today));
      console.log(`  저장: drafts/${t.id}.md (출처 ${facts.sources.length}개${out.bad.length ? `, ⚠️ 근거 없는 숫자 ${out.bad.length}개` : ""})`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${(e as Error).message}`);
      if (e instanceof Anthropic.AuthenticationError) break;
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
