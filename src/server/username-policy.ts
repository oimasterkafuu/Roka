export interface UsernamePolicyResult {
  violated: boolean;
  normalized: string;
}

const LEETSPEAK: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '9': 'g',
  '@': 'a',
  $: 's',
};

const STRONG_VIOLATIONS = [
  'shabi',
  'shadiao',
  'caonima',
  'nimabi',
  'nibaba',
  'mabi',
  'wocao',
  'gouzaizhong',
  'gouniangyang',
  'nmsl',
  'cnm',
  'nmd',
  'tmd',
  'fuck',
  'shit',
  'shxt',
  'bitch',
  'dick',
  'wtf',
  'damn',
  'asshole',
  'dumbass',
  'douchebag',
  'cunt',
  'faggot',
  'nigger',
  'nigga',
  'whore',
  'slut',
  'porn',
  'rape',
  'blowjob',
  'handjob',
  'hentai',
  'nsfw',
  'huangpian',
  'chengrenpian',
  'luoliao',
  'heilhitler',
  'neonazi',
  'nazism',
  'whitepower',
  'gay',
  'lesbian',
  'homosexual',
  'lgbt',
  'queer',
  'bisexual',
  'pansexual',
  'tongxinglian',
  'shuangxinglian',
] as const;

const SAFE_CONTEXTS: Partial<Record<(typeof STRONG_VIOLATIONS)[number], RegExp>> = {
  cunt: /scunthorpe/g,
  dick: /dickens|dickerson|dickinson/g,
  rape: /grape/g,
};

const BOUNDED_VIOLATIONS = ['sb', 'ysb', 'nigesb', 'cock', 'kkk', 'nazi'];
const BOUNDED_VIOLATION_PATTERN = new RegExp(
  `(?<![a-z@$])(?:${BOUNDED_VIOLATIONS.map((term) =>
    [...term]
      .map((letter) => {
        const lookalikes = Object.keys(LEETSPEAK).filter((character) => LEETSPEAK[character] === letter);
        return `[${letter}${lookalikes.join('')}]`;
      })
      .join('[^a-z0-9@$]*'),
  ).join('|')})(?![a-z@$])`,
  'g',
);
const NUMBER_CODE_PATTERN = /^(?:114514|1919810|54088|54188|08845)+$/;

const foldUsername = (username: string): string => username.normalize('NFKC').toLowerCase();

const normalizeFoldedUsername = (folded: string): string =>
  folded.replace(/[^a-z0-9@$]/g, '').replace(/[0-9@$]/g, (character) => LEETSPEAK[character] ?? character);

export const normalizeUsernameForPolicy = (username: string): string =>
  normalizeFoldedUsername(foldUsername(username));

const hasBoundedViolation = (folded: string): boolean => {
  for (const [token] of folded.matchAll(BOUNDED_VIOLATION_PATTERN)) {
    if (/[a-z@$]/.test(token)) return true;
  }
  return false;
};

const hasNumberCode = (folded: string): boolean =>
  folded.split(/[a-z@$]+/).some((group) => {
    const runs = group.match(/\d+/g) ?? [];
    return runs.some((run) => NUMBER_CODE_PATTERN.test(run)) || NUMBER_CODE_PATTERN.test(runs.join(''));
  });

export const inspectUsername = (username: string): UsernamePolicyResult => {
  const folded = foldUsername(username);
  const normalized = normalizeFoldedUsername(folded);
  return {
    violated:
      hasNumberCode(folded) ||
      hasBoundedViolation(folded) ||
      STRONG_VIOLATIONS.some((term) => {
        const safeContext = SAFE_CONTEXTS[term];
        return (safeContext ? normalized.replace(safeContext, '_') : normalized).includes(term);
      }),
    normalized,
  };
};
