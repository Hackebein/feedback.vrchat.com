import type { ElasticsearchQuery } from "searchkit";

const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const KATAKANA = /^[\p{Script=Katakana}ー]+$/u;
const TOPIC_WORD = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Latin}\p{N}]/u;
const TOPIC_FILLER = new Set(["私", "自分"]);
const TIMING_WORDS = new Set(["前", "後", "直前", "直後", "前後"]);
const UNPARSED_CUE = /(?:前後|[前後](?:[にはとも]|では)|てから|いたら|うとすると|ない|なかった|なく|ません)/u;

function topicWords(text: string): string[] {
  const words: Array<{ value: string; end: number }> = [];
  for (const { segment, index, isWordLike } of segmenter.segment(text)) {
    if (!isWordLike || !TOPIC_WORD.test(segment) || TOPIC_FILLER.has(segment)) continue;
    const previous = words.at(-1);
    if (previous?.end === index && KATAKANA.test(previous.value) && KATAKANA.test(segment)) {
      // The index keeps adjacent katakana together, including technical nouns.
      previous.value += segment;
      previous.end += segment.length;
    } else {
      words.push({ value: segment, end: index + segment.length });
    }
  }
  return [...new Set(words.map(({ value }) => value))];
}

function hasUnparsedCue(text: string, words: string[]): boolean {
  return UNPARSED_CUE.test(text) || words.some((word) => TIMING_WORDS.has(word));
}

type Timing = "before" | "after" | "when";
type Trigger = { subject: string; timing: Timing; forms: Record<Timing, readonly string[]> };

const EVENT_FORMS: Array<Record<Timing, readonly string[]>> = [
  {
    before: ["を開く前", "を開く直前", "を開ける前"],
    after: ["を開いた後", "を開いた直後", "を開いてから"],
    when: ["を開くと", "を開いたら", "を開こうとすると", "を開けると"],
  },
  {
    before: ["に入る前", "に入る直前", "に入室する前"],
    after: ["に入った後", "に入った直後", "に入ってから", "に入室した後"],
    when: ["に入ると", "に入ったら", "に入室すると"],
  },
  {
    before: ["する前", "する直前", "の前", "直前", "前"],
    after: ["した後", "した直後", "してから", "の後", "直後", "後"],
    when: ["すると", "したら"],
  },
];
const BARE_EVENT = /^(?:ログイン|サインイン|起動|再起動|更新|アップロード|ダウンロード|接続|ロード)$/u;
const EVENT_READERS = EVENT_FORMS.flatMap((forms) => (["before", "after", "when"] as const).map((timing) => ({
  timing,
  forms,
  pattern: new RegExp(`^([^、,。！？?]{1,34}?)(${forms[timing].join("|")})(?:には|では|に|は)?[、, ]*(.+)$`, "u"),
})));

type Predicate = { matches: string[]; conflicts: string[] };
type Forms = { positive: string[]; negative: string[] };
const VERBAL_NOUNS = ["アップロード", "ダウンロード", "クラッシュ", "フリーズ", "読み込み", "ロード", "ログイン",
  "動作", "機能", "反応", "表示", "更新", "保存", "再生", "起動", "接続", "同期", "送信", "受信"];
const VERBAL_ENDINGS: Forms[] = [
  { positive: ["する", "した", "します", "しました"], negative: ["しない", "しなかった", "しません", "しなくなる", "しなくなった", "しなくなりました"] },
  { positive: ["できる", "できた", "できます", "できました", "出来る", "出来ます", "出来ました"], negative: ["できない", "できなかった", "できません", "できなくなる", "できなくなった", "できなくなりました", "出来ない", "出来なくなった", "出来なくなりました"] },
  { positive: ["される", "された", "されます", "されました"], negative: ["されない", "されなかった", "されません", "されませんでした", "されなくなる", "されなくなった", "されなくなりました"] },
];
const ORDINARY_VERBS: Forms[] = [
  { positive: ["開く", "開ける", "開けた", "開きます", "開けます"], negative: ["開けない", "開かない", "開けなかった", "開けません", "開けなくなった", "開けなくなる"] },
  { positive: ["使える", "使えます", "使えた"], negative: ["使えない", "使えません", "使えなかった", "使えなくなる", "使えなくなった"] },
  { positive: ["聞こえる", "聞こえます", "聞こえた"], negative: ["聞こえない", "聞こえません", "聞こえなかった", "聞こえなくなる", "聞こえなくなった"] },
  { positive: ["見える", "見えます", "見えた"], negative: ["見えない", "見えません", "見えなかった", "見えなくなる", "見えなくなった"] },
];

function readingForForms(text: string, forms: Forms, stem?: string, bareAction = false): Predicate | undefined {
  const isNegative = forms.negative.includes(text);
  if (!isNegative && !forms.positive.includes(text) && !(bareAction && text === "")) return undefined;
  const wording = (entries: string[]) => stem ? entries.map((entry) => stem + entry) : entries;
  const qualified = (entries: string[]) => entries.flatMap((form) => ["わけではない", "ことはない", "ことがない"].map((suffix) => form + suffix));
  const negative = wording(forms.negative);
  if (isNegative) {
    const reversible = forms.negative.filter((form) => /(?:ない|なかった|なる|なった)$/u.test(form));
    return { matches: negative, conflicts: wording(qualified(reversible)) };
  }
  const dictionary = forms.positive.filter((form) => /[るく]$/u.test(form));
  const reversible = forms.positive.filter((form) => /[るくた]$/u.test(form));
  return {
    matches: stem && bareAction ? [stem] : wording(forms.positive),
    conflicts: [...negative, ...wording([...qualified(reversible), ...dictionary.map((form) => `${form}ようにならない`)])],
  };
}

function readPredicate(text: string, allowBareCrash = false): Predicate | undefined {
  const noun = VERBAL_NOUNS.find((term) => text.startsWith(term));
  if (noun) {
    const bare = allowBareCrash && (noun === "クラッシュ" || noun === "フリーズ");
    for (const [family, forms] of VERBAL_ENDINGS.entries()) {
      const bareAction = bare && family === 0;
      const reading = readingForForms(text.slice(noun.length), {
        positive: forms.positive,
        negative: bareAction ? [...forms.negative, "はしない", "はしなかった", "が起きない", "が発生しない", "は発生しない"] : forms.negative,
      }, noun, bareAction);
      if (reading) return reading;
    }
    return undefined;
  }
  for (const forms of ORDINARY_VERBS) {
    const reading = readingForForms(text, forms);
    if (reading) return reading;
  }
  return undefined;
}

type Observation = { topics: string[]; predicate: Predicate };

function readObservation(text: string, allowImpliedTopic: boolean): Observation | undefined {
  const implied = allowImpliedTopic && readPredicate(text, true);
  if (implied) return { topics: [], predicate: implied };
  for (const particle of text.matchAll(/[がはを]/gu)) {
    const predicate = readPredicate(text.slice(particle.index + 1));
    if (!predicate) continue;
    const topic = text.slice(0, particle.index);
    const topics = topicWords(topic);
    if (/[、,。]/u.test(topic) || hasUnparsedCue(topic, topics)) return undefined;
    if (topics.length >= 1 && topics.length <= 4) return { topics, predicate };
  }
  return undefined;
}

function phrases(field: string, wording: readonly string[], slop = 0): ElasticsearchQuery {
  return { bool: {
    should: wording.map((query) => ({ match_phrase: { [`${field}.phrase`]: { query, slop } } })),
    minimum_should_match: 1,
  } };
}

function reportFields(clause: (field: string) => ElasticsearchQuery): ElasticsearchQuery {
  return { dis_max: { queries: ([["title", 4], ["details", 1]] as const).map(([field, boost]) => ({
    constant_score: { filter: clause(field), boost },
  })) } };
}

type Interval =
  | { match: { query: string; ordered: true; max_gaps: 0 } }
  | { any_of: { intervals: Interval[] } }
  | { all_of: { ordered: true; max_gaps: number; intervals: Interval[] } };

function alternatives(forms: readonly string[]): Interval {
  return either(...forms.map(exact));
}

function exact(query: string): Interval {
  return { match: { query, ordered: true, max_gaps: 0 } };
}

function either(...intervals: Interval[]): Interval {
  return { any_of: { intervals } };
}

function nearby(max_gaps: number, ...intervals: Interval[]): Interval {
  return { all_of: { ordered: true, max_gaps, intervals } };
}

function eventForms(trigger: Trigger, timing: Timing): string[] {
  return trigger.forms[timing].map((ending) => trigger.subject + ending);
}

function intervalsIn(field: string, scope: Interval): ElasticsearchQuery {
  return { intervals: { [`${field}.phrase`]: scope } };
}

function stateEvidence(field: string, observation: Observation, forms: string[], trigger?: Trigger): ElasticsearchQuery {
  const head = observation.topics.at(-1);
  const events = trigger ? eventForms(trigger, trigger.timing) : [];
  const predicate = alternatives(forms);
  if (!head) {
    if (!events.length) return phrases(field, forms);
    if (forms.length > 1) {
      // One intervening particle fits without transposing the event and the negative verb.
      return phrases(field, events.flatMap((event) => forms.map((form) => `${event} ${form}`)), 1);
    }
    return { bool: { should: events.map((wording) => intervalsIn(field, nearby(4, exact(wording), predicate))), minimum_should_match: 1 } };
  }
  const topic = exact(head);
  const must = [intervalsIn(field, nearby(trigger ? 4 : 3, topic, predicate)),
    ...observation.topics.slice(0, -1).map((word) => phrases(field, [word]))];
  if (trigger) {
    // Keep the condition close to the topic without multiplying every inflection by every timing form.
    const event = alternatives(events);
    must.push(intervalsIn(field, either(nearby(4, event, topic), nearby(2, topic, event))));
  }
  return { bool: { must } };
}

function observationQuery(observation: Observation, trigger?: Trigger): ElasticsearchQuery {
  const { predicate } = observation;
  const must = [reportFields((field) => stateEvidence(field, observation, predicate.matches, trigger))];
  const conflictTrigger = observation.topics.length ? trigger : undefined;
  const mustNot = [reportFields((field) => stateEvidence(field, observation, predicate.conflicts, conflictTrigger))];
  if (trigger) {
    // A report with the opposite timing about the same event is ambiguous here.
    const opposite = eventForms(trigger, trigger.timing === "before" ? "after" : "before");
    mustNot.push(reportFields((field) => phrases(field, opposite)));
  }
  return { bool: { must, must_not: mustNot } };
}

export function japaneseQuestionQuery(input: string): ElasticsearchQuery | undefined {
  if (input.length > 160 || !KANA.test(input) || /["“”「」『』:[\]{}\\]/u.test(input)) return undefined;
  const normalized = input.normalize("NFKC").trim();
  const lead = /^(?:なぜ|どうして)[、, ]*/u;
  const fullQuestion = lead.test(normalized) || /(?:\?|(?:です|ます|ません)か。?)$/u.test(normalized);
  const sentence = normalized.replace(lead, "")
    .replace(/[?!.。]+$/u, "")
    .replace(/(?:のはなぜですか|のはどうしてですか|のでしょうか|のですか|でしょうか|ですか|か)$/u, "");
  for (const { timing, forms, pattern } of EVENT_READERS) {
    const match = pattern.exec(sentence);
    if (!match) continue;
    const [, subject, ending, text] = match;
    const words = topicWords(subject);
    if (words.length === 0 || words.length > 3 || hasUnparsedCue(subject, words)) continue;
    if (/^の?直?[前後]$/u.test(ending) && !BARE_EVENT.test(subject)) continue;
    const observation = readObservation(text, true);
    if (observation) return observationQuery(observation, { subject, forms, timing });
  }
  // Leave compact searches on their established keyword and bilingual paths.
  const observation = fullQuestion && readObservation(sentence, false);
  return observation ? observationQuery(observation) : undefined;
}
