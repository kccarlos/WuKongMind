// Voice bench: the little the grader has to know about words. Transcripts of speech often lack punctuation, so a Chinese
// question is also recognised by its question words.

// A transcript may come in Traditional Chinese, but the rules are written in Simplified. These are the characters
// of the tasks and patterns that differ, in the same order as their Simplified forms. A new task with other characters needs them added here.
const TRADITIONAL =
  '並佈併來俱個們側備傢兒內兩別剋剛動勞唸問單嗎噹圖報塊壞壽嬰實寫寶尅對屜層幾庫廻彆彈後從復應掛換損擔據攝敗數時書會條楓業樓標樹機檯檸欄欵沒淺測溫溼濕為烏煩熱爲獲現當盃監盤瞭確碼種穫筆箇簽籤約紅紙結給絲經綠網緑總續纔罣聯聽臺舊荳菓萬著蓋蔴薩藉處號蠟裏裡製複襪見規視覺訂計討記訪設評話該認說説調請論講護讀變貝貨費貼購跤車軸轉辦迴這週進過遠選還邊郵針鋼錶鍵鍾鏡鐘鐵長門開間関闇關隨隻電靜頁頭題額顏顔類颱館餵駕鬆鬧鮮鳥鹽麵麼麽點鼕齣龍妳麪祇';
const SIMPLIFIED =
  '并布并来具个们侧备家儿内两别克刚动劳念问单吗当图报块坏寿婴实写宝克对屉层几库回别弹后从复应挂换损担据摄败数时书会条枫业楼标树机台柠栏款没浅测温湿湿为乌烦热为获现当杯监盘了确码种获笔个签签约红纸结给丝经绿网绿总续才挂联听台旧豆果万着盖麻萨借处号蜡里里制复袜见规视觉订计讨记访设评话该认说说调请论讲护读变贝货费贴购交车轴转办回这周进过远选还边邮针钢表键钟镜钟铁长门开间关暗关随只电静页头题额颜颜类台馆喂驾松闹鲜鸟盐面么么点冬出龙你面只';
const SIMPLIFIED_OF = new Map([...TRADITIONAL].map((char, i) => [char, [...SIMPLIFIED][i] ?? char]));

/** The text as the rules are written. For matching only: the log keeps what really came. */
export function simplified(text: string): string {
  return text.replace(/\p{Script=Han}/gu, char => SIMPLIFIED_OF.get(char) ?? char);
}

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
