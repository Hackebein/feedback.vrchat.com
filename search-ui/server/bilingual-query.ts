import type { ElasticsearchQuery } from "searchkit";
import { isFullSearchQuestion, moveLeadingCondition } from "./question-search";
import { instantSearchStrictQuery, textSearchAttributes, withPlatformBoard } from "./searchkit-config";

type Language = "en" | "ja";
type Timing = "before" | "after";
type Device = "headphones" | "speakers";
type AudioIntent = {
  platform?: "android" | "ios";
  timing: Timing;
  works: boolean;
  pair?: [Device, Device];
};

const KEYWORDS = [
  {
    en: /^(?:vrchat )?inventory crash(?:es|ed|ing)?$/u,
    ja: /^(?:vrchat(?:の|\s+))?インベントリ(?:を開くと|が|で)?\s*(?:クラッシュ(?:する|した|します)?|強制終了)$/u,
    terms: { en: [["inventory"], ["crash"]], ja: [["インベントリ"], ["クラッシュ", "強制終了"]] },
  },
  {
    en: /^avatar upload(?:s|ed|ing)?$/u,
    ja: /^アバター(?:の|を)?\s*アップロード(?:する|した)?$/u,
    terms: { en: [["avatar"], ["upload"]], ja: [["アバターを", "アバターが", "アバターの", "アバター(vrm)を"], ["アップロード"]] },
  },
];

const JP_HEADPHONES = ["ヘッドホン", "ヘッドフォン"];
const JP_SPEAKERS = ["スピーカー"];
const JP_DEVICE: Record<Device, string[]> = { headphones: JP_HEADPHONES, speakers: JP_SPEAKERS };
const JP_GENERAL = ["オーディオデバイス", "音声デバイス", "オーディオ出力", "音声出力"];

const EN_WORKS = ["mic works", "microphone works", "mic is working", "microphone is working",
  "can use the mic", "can use the microphone"];
const EN_FAILURE = ["stops working", "does not work", "doesn't work", "did not work", "didn't work",
  "no longer works", "is not working", "can't use the mic", "can't use the microphone", "cannot use the microphone",
  "stop using the microphone", "breaks the microphone", "breaks microphone", "breaks the mic", "microphone fails", "mic fails"];
const EN_NEGATED_FAILURE = ["does not stop working", "doesn't stop working", "did not stop working", "never stops working",
  "does not fail", "doesn't fail", "not broken"];
const JP_WORKS = ["使える", "使えます", "動作する", "動作します", "機能する"];
const JP_FAILURE = ["使えない", "使えなくなる", "使えなくなった", "使えません", "動作しない", "動作しなくなる",
  "機能しない", "機能しなくなる", "使えるようにならない", "使えるわけではない"];
const JP_NEGATED_FAILURE = ["使えないわけではない", "使えなくなることはない", "動作しないわけではない"];

function parseEnglishAudio(q: string): AudioIntent | undefined {
  const parsed = /^(?:(?:my|the) )?(?:(android|ios) )?(?:mic|microphone) (work(?:s|ed)?(?: fine)?|stop(?:s|ped)? working|no longer works?|does not work|doesn't work|did not work|didn't work|is not working)(?: on (android|ios))? (?:(?:right|immediately|just) )?(before|after|when|every time|once i) (.+)$/u.exec(moveLeadingCondition(q));
  if (!parsed) return undefined;
  const [, leadingPlatform, state, subjectPlatform, time, eventWithPlatform] = parsed;
  const suffix = / on (android|ios)$/u.exec(eventWithPlatform);
  const platforms = new Set([leadingPlatform, subjectPlatform, suffix?.[1]].filter(Boolean));
  if (platforms.size > 1) return undefined;
  const platform = (leadingPlatform ?? subjectPlatform ?? suffix?.[1]) as AudioIntent["platform"];
  const event = (suffix ? eventWithPlatform.slice(0, suffix.index) : eventWithPlatform).replace(/^(?:i|we|you) /u, "");
  const pair = /^(?:switch(?:ed|es|ing)?|chang(?:e|ed|es|ing)) (?:from )?(headphone|speaker)s? to (headphone|speaker)s?$/u.exec(event);
  if (pair ? pair[1] === pair[2] : !/^(?:switch(?:ed|es|ing)?|chang(?:e|ed|es|ing)) (?:to )?(?:another |different )?audio (?:output )?devices?$/u.test(event)) return undefined;
  return {
    platform,
    timing: time === "before" ? "before" : "after",
    works: /^work/u.test(state),
    ...(pair && { pair: [`${pair[1]}s`, `${pair[2]}s`] as [Device, Device] }),
  };
}

function parseJapaneseAudio(q: string): AudioIntent | undefined {
  const parsed = /^(?:(android|ios)(?:版)?(?:では|で|の)?\s*)?(.+?)(?:切り替え|切替え)(る前|た直後|た後|てから|たら)(?:には|に|は)?[、, ]*(?:マイク|マイクロフォン)(?:が|は|を)(.+?)(?:のですが|です)?$/u.exec(q);
  if (!parsed) return undefined;
  const [, platform, device, time, state] = parsed;
  const works = JP_WORKS.includes(state);
  if (!works && !JP_FAILURE.includes(state)) return undefined;
  const names = /^(ヘッドホン|ヘッドフォン|スピーカー)から(ヘッドホン|ヘッドフォン|スピーカー)(?:に|へ)$/u.exec(device);
  const pair = names?.slice(1).map((name): Device => name === "スピーカー" ? "speakers" : "headphones") as AudioIntent["pair"];
  if (pair ? pair[0] === pair[1] : !JP_GENERAL.some((name) => device === `${name}を`)) return undefined;
  return { platform: platform as AudioIntent["platform"], timing: time === "る前" ? "before" : "after", works, pair };
}

function alternatives(queries: ElasticsearchQuery[]): ElasticsearchQuery {
  return queries.length === 1 ? queries[0]! : { dis_max: { queries } };
}

function fieldPhrases(field: string, phrases: readonly string[]): ElasticsearchQuery {
  return alternatives(phrases.map((query) => ({ match_phrase: { [`${field}.phrase`]: { query } } })));
}

function reportFields(query: (field: string) => ElasticsearchQuery): ElasticsearchQuery {
  return alternatives(["title", "details"].map(query));
}

function closePhrases(field: string, groups: readonly (readonly string[])[], maxGaps: number, ordered: boolean): ElasticsearchQuery {
  const intervals = groups.map((group) => {
    const matches = group.map((query) => ({ match: { query } }));
    return matches.length === 1 ? matches[0]! : { any_of: { intervals: matches } };
  });
  return { intervals: { [`${field}.phrase`]: { all_of: { intervals, max_gaps: maxGaps, ordered } } } };
}

function keywordQuery(groups: readonly string[][], language: Language): ElasticsearchQuery {
  const maxGaps = language === "ja" ? 12 : 4;
  return reportFields((field) => ({ bool: {
    must: [closePhrases(field, groups, maxGaps, language === "ja")],
    boost: field === "title" ? maxGaps + 2 : 1,
  } }));
}

function japaneseDevices(pair?: AudioIntent["pair"]): string[] {
  if (!pair) return JP_GENERAL.map((name) => `${name}を`);
  return JP_DEVICE[pair[0]].flatMap((from) => JP_DEVICE[pair[1]].flatMap((to) => [`${from}から${to}に`, `${from}から${to}へ`]));
}

function japaneseEvent(pair: AudioIntent["pair"], timing: Timing): string[] {
  const verbs = timing === "before" ? ["切り替える前", "切替える前"] : ["切り替えた後", "切り替えた直後", "切り替えてから", "切り替えたら", "切替えた後"];
  return japaneseDevices(pair).flatMap((device) => verbs.map((verb) => `${device}${verb}`));
}

function japaneseState(states: readonly string[]): string[] {
  return ["マイク", "マイクロフォン"].flatMap((mic) => ["が", "は", "を"].flatMap((particle) =>
    states.map((state) => `${mic}${particle}${state}`),
  ));
}

function japaneseAudio(intent: AudioIntent, generalize: boolean): ElasticsearchQuery {
  const { platform, timing, works } = intent;
  const pair = generalize ? undefined : intent.pair;
  const opposite = timing === "before" ? "after" : "before";
  const conditions = reportFields((field) => ({
    bool: {
      must: [fieldPhrases(field, japaneseEvent(pair, timing)), fieldPhrases(field, japaneseState(works ? JP_WORKS : JP_FAILURE))],
      must_not: [fieldPhrases(field, japaneseState(works ? JP_FAILURE : JP_NEGATED_FAILURE))],
    },
  }));
  const excluded = [reportFields((field) => fieldPhrases(field, japaneseEvent(pair, opposite)))];
  if (generalize && intent.pair) {
    const [from, to] = intent.pair;
    excluded.push(reportFields((field) => fieldPhrases(field, [...japaneseDevices([from, to]), ...japaneseDevices([to, from]), "音声入力"])));
  }
  return {
    bool: {
      must: [conditions],
      ...(platform && { filter: [withPlatformBoard(platform, textSearchAttributes,
        { multi_match: { query: platform, fields: ["title", "details"] } },
      )] }),
      must_not: excluded,
    },
  };
}

function englishAudio(intent: AudioIntent, generalize: boolean): ElasticsearchQuery {
  const { platform, timing, works, pair } = intent;
  const event = pair ? `from ${pair[0]} to ${pair[1]}` : "audio devices";
  const prefix = `My${platform ? ` ${platform}` : ""} microphone`;
  const query = `${prefix} ${works ? "works" : "stops working"} ${timing} switching ${event}`;
  const opposite = timing === "before" ? "after" : "before";
  const eventParts = pair && !generalize ? [[pair[0]], ["to"], [pair[1]]] : [["audio device", "audio output device"]];
  const opposingTiming = reportFields((field) => closePhrases(field, [[opposite], ["switch", "change"], ...eventParts], 4, true));
  // Keep the existing event and platform rules. The explicit state requirement
  // also covers affirmative questions, for which “work” alone is ambiguous.
  return { bool: {
    must: [instantSearchStrictQuery(query, textSearchAttributes, undefined, "strict", generalize),
      reportFields((field) => fieldPhrases(field, works ? EN_WORKS : EN_FAILURE))],
    must_not: [opposingTiming, reportFields((field) => fieldPhrases(field, works ? EN_FAILURE : EN_NEGATED_FAILURE))],
  } };
}

export type BilingualQuery = { native?: ElasticsearchQuery; translated: ElasticsearchQuery; paired: boolean };

export function bilingualQuery(input: string, generalize = false): BilingualQuery | undefined {
  if (input.length > 240) return undefined;
  const q = input.normalize("NFKC").trim().toLowerCase().replaceAll("’", "'")
    .replace(/[?!。]+$/u, "").replace(/\s+/gu, " ");
  const language: Language = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(q) ? "ja" : "en";
  const keyword = KEYWORDS.find((entry) => entry[language].test(q));
  const otherLanguage = language === "ja" ? "en" : "ja";
  if (keyword) return { translated: keywordQuery(keyword.terms[otherLanguage], otherLanguage), paired: false };

  if (isFullSearchQuestion(input)) return undefined;
  const audio = language === "ja" ? parseJapaneseAudio(q) : parseEnglishAudio(q);
  if (!audio) return undefined;
  const ja = japaneseAudio(audio, generalize);
  const en = englishAudio(audio, generalize);
  return { native: language === "ja" ? ja : en, translated: language === "ja" ? en : ja, paired: Boolean(audio.pair) };
}
