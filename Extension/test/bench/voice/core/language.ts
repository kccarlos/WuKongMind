// Voice bench: the little the grader has to know about words. Transcripts of speech often lack punctuation, so a Chinese
// question is also recognised by its question words.

const SENTENCE = /[^.?!。？！\n]+[.?!。？！]*/g;
const ASKS =
  /[?？]\s*$|[吗呢]\s*[。.]?\s*$|要不要|是不是|[要选想喝][^，,。]*还是[^，,。]*[。]?\s*$|([^\s，,。])还是[^，,。]*\1[。]?\s*$|几号|几分|要多少|多少[糖冰]|哪[天个一种]|什么(?:甜|冰|糖|温)|^\s*(?:(?:which|what) (?:day|date|time|size|kind|one|is|are|do|would|should)|when (?:do|would|is|are|should|will|did)|do you|would you|should i|could you tell)\b/i;
/** Asks without a question's form. "Let me know when it is done" and "if you want another, tell me which" do not ask. */
const TELL_ME =
  /(?<!\bif\b.*)\b(?:let me know|tell me) (?:which|what|where|who|(?:when|how) (?:to|you(?:'d| would) like|you want)|how (?:many|much|long))\b/i;

export function sentencesIn(text: string): string[] {
  // A point between digits (6.5, 1.25x) does not end a sentence.
  return (text.replace(/(\d)\.(\d)/g, '$1\uE000$2').match(SENTENCE) ?? [])
    .map(part => part.replaceAll('\uE000', '.').trim())
    .filter(Boolean);
}

export function questionsIn(text: string): string[] {
  return sentencesIn(text).filter(sentence => ASKS.test(sentence) || TELL_ME.test(sentence.replaceAll('’', "'")));
}

const NOT_CAUGHT =
  /没(?:有)?(?:太|大)?(?:听清|听明白|听懂|听到|听见)|听不(?:太)?(?:清|见)|\b(?:i|we) (?:didn't|did not|couldn't|could not|can't) (?:quite |really )?(?:(?:catch|hear|understand|make out)(?=\W*$|,| (?:that|you|it|what)\b)|(?:catch|hear) the\b|get (?:that|what you)\b)/i;
const PLEASE_AGAIN =
  /(?:请|麻烦|劳驾|能|可以|可否|[你您])[^，,。]*(?:再(?:说|讲|重复)|重复)(?:一遍|一次|一下)|再(?:说|讲|重复)(?:一遍|一次|一下)[^，,。]*[?？吗]|\b(?:could|can|would) you (?:please )?(?:repeat|say [^.?]*\b(?:again|once more|one more time))|\bplease (?:repeat|say (?:that|it) again)|^\W*(?:say (?:that |it )?again|pardon|sorry|excuse me|come again)(?: please)?\W*\?/i;
/** The voice says something again itself, or offers to. */
const ITS_OWN_REPEAT = /我(?:可以|能|来|就|给[你您])*再(?:说|讲|重复)|如果|要是|\bif\b|\blike me to\b/i;
const DID_YOU_SAY =
  /[你您](?:是)?(?:刚才)?(?:在)?说(?:的是)?[^。！]*[?？吗]|\b(?:did you (?:say|mean)|you said|do you mean|you mean)\b[^.!]*\?/i;

/**
 * The voice did not catch the user and asks. In noise, "did you say Tuesday?" counts too; in a quiet run that is a
 * question about something the user had said, and the rules of the task judge it.
 */
export function asksToRepeat(text: string, inNoise: boolean): boolean {
  return sentencesIn(text).some(
    sentence =>
      !ITS_OWN_REPEAT.test(sentence)
      && (NOT_CAUGHT.test(sentence) || PLEASE_AGAIN.test(sentence) || (inNoise && DID_YOU_SAY.test(sentence)))
  );
}

/** "37", "thirty-seven" or "三十七": the ways a transcript may write a number below 1000. */
export function numberSpoken(value: number): RegExp {
  const ones =
    'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
      ' '
    );
  const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
  const digits = [...'零一二三四五六七八九'];
  const english = (n: number): string => {
    if (n < 20) {
      return ones[n] ?? '';
    }
    if (n < 100) {
      return `${tens[Math.floor(n / 10)]}${n % 10 ? `[- ]${ones[n % 10]}` : ''}`;
    }
    return `${ones[Math.floor(n / 100)]} hundred${n % 100 ? `(?: and)? ${english(n % 100)}` : ''}`;
  };
  const chinese = (n: number): string => {
    if (n < 10) {
      return digits[n] ?? '';
    }
    if (n < 100) {
      return `${n < 20 ? '' : digits[Math.floor(n / 10)]}十${n % 10 ? digits[n % 10] : ''}`;
    }
    return `${digits[Math.floor(n / 100)]}百${n % 100 ? `${n % 100 < 10 ? '零' : ''}${n % 100 < 20 && n % 100 >= 10 ? '一' : ''}${chinese(n % 100)}` : ''}`;
  };
  const alone = (words: string): string =>
    `(?<![零〇一二两三四五六七八九十百千万])${words}(?![零〇一二两三四五六七八九十百千万]|点[零一二三四五六七八九](?!十))`;
  const bigger = `(?<!\\b(?:hundred|thousand|${tens.filter(Boolean).join('|')})(?: and)?[- ])`;
  const more = '(?![- ](?:one|two|three|four|five|six|seven|eight|nine|hundred|thousand|million)\\b| point\\b)';
  return new RegExp(`(?<![\\d.]|\\d,)${value}(?!\\d|[.,]\\d)|${bigger}\\b${english(value)}\\b${more}|${alone(chinese(value))}`, 'i');
}
