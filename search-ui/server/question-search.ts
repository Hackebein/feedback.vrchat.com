const QUESTION_START = /^(?:why(?:\s+(?:do|does|did|is|are|was|were|has|have))?\s+|what\s+(?:causes|makes)\s+|how\s+(?:do|can)\s+(?:i|we)\s+(?:fix|stop)\s+|where\s+(?:has|have|did)\s+)/iu;
const JAPANESE_QUESTION = /^(?:なぜ|どうして(?!も))|(?:のはなぜ|のはどうして|ですか|ますか|ませんか|しょうか)[。.!]*$/u;
const CONDITION = /\s+(even though|when|while|every time|as soon as|(?:(?:immediately|right|just)\s+)?(?:before|after)|once(?=\s+(?:i|we|you|it|the|my|our|your)\b))\s+/iu;
const LEADING_CONDITION = /^(before|after|when|while|every time|as soon as)\s+([^,]+),\s+([^,]+)$/iu;
const REPORT_SUBJECT = /^(?:my|our|the|i|we|vrchat|nobody|no one)\b/iu;
const REPORT_PREDICATE = /\b(?:crash(?:es|ed|ing)?|crackl(?:e|es|ed|ing)|freez(?:e|es|ing)|froze|frozen|lags?|lagging|stops?|stopped|(?:is|are|was|were) not|appear(?:s|ed)?|works?|(?:can't|cannot|couldn't|doesn't|don't|didn't|never)|stuck)\b/iu;
const WORD = /[\p{L}\p{M}\p{N}]+(?:['\u2019-][\p{L}\p{M}\p{N}]+)*/gu;
const FILLER = new Set([
  "a", "all", "am", "an", "are", "be", "been", "being", "can", "do", "does", "did",
  "i", "i'm", "is", "it", "it's", "me", "my", "our", "the", "there", "vrchat", "was", "we", "were",
]);
const NEGATION = /\b(?:no|not|never|cannot|cant|can't|couldn't|didn't|doesn't|don't|isn't|aren't|wasn't|weren't|won't|without|unless)\b/iu;
const FAILURE = /\b(?:stop(?:s|ped)? working|no longer work(?:s|ing)?|(?:doesn't|don't|didn't|won't|does not|do not|did not) work(?:ing)?)\b/iu;
const STUCK = /\b(?:gets?|getting|got|stays?) stuck\b/iu;
const ACTION = /\b(?:not\s+(?:being\s+)?|(?:cannot|can't|cant|couldn't|won't|doesn't|didn't|don't|never)\s+|fails?\s+to\s+)(?:(?:i|we)\s+)?(hear\s+me\b|(?:log|logging|sign)\s+in\b|[\p{L}\p{M}]+)/iu;
const STOPPING = /\b(?:stop(?:s|ped)?|no longer)\s+([\p{L}\p{M}]+ing)\b/iu;
const ABSENCE = /\bno\s+(?!longer\b|one\b)([\p{L}\p{M}]+)/iu;
const FAILURES = ["break", "broken", "fail", "stuck", "stop working", "no longer work", "not working", "doesn't work"];
const OUTGOING_VOICE = /^(?:(?:can't|cannot|cant|couldn't)\s+(?:other\s+)?(?:players|people|users|friends)|(?:nobody|no one)\s+can)\s+hear\s+me\b/iu;
const APPEAR = /\bappear(?:s|ed)?\b/iu;
const AUDIO_DEVICE_CHANGE = /^(?:switch(?:ed|es|ing)?|chang(?:e|ed|es|ing)) (?:to )?(?:(?:another|different) )?(audio (?:devices?|(?:inputs?|outputs?)(?: devices?)?)|inputs?)$/iu;
const AUDIO_DEVICE_PAIR = /^(?:switch(?:ed|es|ing)?|chang(?:e|ed|es|ing)) (?:from )?(headphones?|speakers?) to (headphones?|speakers?)$/iu;
const AUDIO_SUBJECT = /\b(?:audio|mics?|microphones?)\b/iu;

export type QuestionPart = { words: string; evidence: string[][] };
export type QuestionReading = { subject: QuestionPart; condition?: QuestionPart; connector?: string; statement?: true };
type EventPattern = readonly (string | readonly string[])[];

export function isFullSearchQuestion(input: string): boolean {
  const text = input.normalize("NFKC").trim();
  return /\?[。.!]*$/u.test(text) || QUESTION_START.test(text) || JAPANESE_QUESTION.test(text);
}

export function moveLeadingCondition(input: string): string {
  const condition = LEADING_CONDITION.exec(input);
  if (!condition) return input;
  const [, cue, event, subject] = condition;
  return `${subject} ${cue.toLowerCase()} ${event}`;
}

export function questionAudioDevicePair({ condition, connector }: QuestionReading) {
  if (!condition || condition.evidence.length > 0 || connector === "even though") return undefined;
  const pair = AUDIO_DEVICE_PAIR.exec(condition.words.toLowerCase());
  const from = pair?.[1]?.replace(/s$/u, "");
  const to = pair?.[2]?.replace(/s$/u, "");
  return from && to && from !== to ? { from, to } : undefined;
}

export function questionEvent({ subject, condition, connector }: QuestionReading): EventPattern[] | undefined {
  if (!condition || condition.evidence.length > 0 || connector === "even though") return undefined;
  const object = AUDIO_DEVICE_CHANGE.exec(condition.words)?.[1]?.toLowerCase();
  if (!object || (!object.startsWith("audio ") && !AUDIO_SUBJECT.test(subject.words))) return undefined;
  const input = object.startsWith("audio input") || !object.startsWith("audio ");
  const output = object.startsWith("audio output");
  const verbs = ["switch", "change"];
  const events: EventPattern[] = [[verbs, output ? "audio device" : ["audio device", "audio input"]]];
  if (!input) events.push([verbs, "audio output device"]);
  return events;
}

function parsePart(text: string, isCondition = false, statement = false): QuestionPart | undefined {
  const evidence: string[][] = [];
  let context = isCondition ? text.replace(/^you\s+/iu, "") : text;
  const failure = FAILURE.exec(context);
  if (failure) {
    evidence.push(FAILURES);
    context = context.replace(failure[0], " ");
  }
  const stuck = STUCK.exec(context);
  if (stuck) {
    evidence.push(["stuck", "stops", "freeze", "hang"]);
    context = context.replace(stuck[0], " ");
  }
  const outgoing = OUTGOING_VOICE.exec(context.trim());
  if (outgoing) {
    evidence.push(["can't hear me", "cant hear me", "cannot hear me", "not hear me", "no one can hear me", "nobody can hear me"]);
    context = context.replace(outgoing[0], " ");
  }
  // Fronted negation with an arbitrary subject is ambiguous without a parser.
  if (/^(?:cannot|can't|cant|couldn't|won't)\s+(?!i\b|we\b)/iu.test(context.trim())) return undefined;
  const action = ACTION.exec(context) ?? STOPPING.exec(context);
  if (action) {
    const verb = action[1];
    if (FILLER.has(verb.toLowerCase()) || NEGATION.test(verb) || /^(?:only|always|during|while|yet)$/iu.test(verb)) return undefined;
    const patterns = [
      `can't ${verb}`, `cant ${verb}`, `cannot ${verb}`, `couldn't ${verb}`, `unable to ${verb}`,
      `fail to ${verb}`, `doesn't ${verb}`, `won't ${verb}`, `never ${verb}`,
    ];
    if (isCondition || /\bbeing\b/i.test(action[0]) || !verb.toLowerCase().endsWith("ing")) {
      patterns.push(`not ${verb}`);
    }
    if (STOPPING.test(action[0])) patterns.push(`stop ${verb}`, `does not ${verb}`, `not ${verb}`);
    evidence.push(patterns);
    context = context.replace(action[0], " ");
  }
  const absence = ABSENCE.exec(context);
  if (absence) {
    const noun = absence[1];
    evidence.push([`no ${noun}`, `without ${noun}`, `missing ${noun}`, `${noun} missing`, `${noun} lost`]);
    context = context.replace(absence[0], " ");
  }
  if (NEGATION.test(context)) return undefined;
  if (statement && !isCondition && APPEAR.test(context)) {
    evidence.push(["appear", "show", "display", "visible"]);
    context = context.replace(APPEAR, " ");
  }
  const words = (context.replace(/\b(?:log(?:s|ged|ging)?|sign(?:s|ed|ing)?)\s+in\b/giu, "login").match(WORD) ?? [])
    .filter((word) => !FILLER.has(word.toLowerCase())).join(" ");
  return words || evidence.length ? { words, evidence } : undefined;
}

export function readQuestion(input: string): QuestionReading | undefined {
  const question = input.trim().replaceAll("\u2019", "'");
  const words = question.match(WORD)?.length ?? 0;
  if (question.length > 240 || /["“”:[\]{}\\]/u.test(question) || words < 3) {
    return undefined;
  }
  const intro = QUESTION_START.exec(question);
  if (intro && words < 6) return undefined;
  const statement = intro === null;
  const body = question.slice(intro?.[0].length ?? 0).replace(/[?.!]+$/u, "");
  const remainder = statement ? moveLeadingCondition(body).replace(/\b(are|is|was|were)n't\b/giu, "$1 not") : body;
  const [subjectText, separator, conditionText, ...rest] = remainder.split(CONDITION);
  if (rest.length) return undefined;
  if (statement) {
    const report = words >= 6 && REPORT_SUBJECT.test(subjectText);
    const timedPhrase = conditionText !== undefined && /(?:before|after)$/iu.test(separator ?? "");
    const predicate = REPORT_PREDICATE.test(subjectText) || OUTGOING_VOICE.test(subjectText);
    if ((!report && !timedPhrase) || !predicate) return undefined;
  }
  // An event helps distinguish a reported loss from a broad request about the missing feature.
  if (conditionText === undefined && ABSENCE.test(subjectText)) return undefined;
  const missing = !statement && /^where\b/i.test(intro[0]) && /\bgone$/i.test(subjectText);
  const subject = parsePart(missing ? subjectText.replace(/\s+gone$/iu, "") : subjectText, false, statement);
  if (!subject) return undefined;
  if (missing) subject.evidence.push(["missing", "disappear", "lost", "gone"]);
  const condition = conditionText === undefined ? undefined : parsePart(conditionText, true);
  if (conditionText !== undefined && !condition) return undefined;
  const connector = separator?.toLowerCase().replace(/^(?:immediately|right|just)\s+/u, "");
  const timing = connector === "once" || connector === "as soon as" ? "after" : connector === "every time" ? "when" : connector;
  return { subject, condition, connector: timing, ...(statement && { statement: true }) };
}
