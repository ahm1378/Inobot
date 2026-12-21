// Keep punctuation and vowel length in identities. More permissive folding
// belongs to search, so e.g. a search for C cannot merge C and C++ projects.
export function normalize(value) {
  return value.normalize('NFKC').toLowerCase()
    .replace(/[يى]/gu, 'ی').replace(/ك/gu, 'ک').replace(/ۀ|هٔ/gu, 'ه')
    .replace(/[\u0640\u064b-\u065f\u0670\u200d\u200e\u200f]/gu, '')
    .replace(/[۰-۹٠-٩]/gu, digit => String(digit.charCodeAt(0) & 15))
    .replace(/[\s\u200c]+/gu, ' ').trim()
}

const ignored = new Set((
  'از به با در تا را رو برای که چیه چیست چه کی کیه کجا کجاست کدام چطور چرا چگونه یه یک این اون آن ' +
  'من خودم تو ما شما او و یا هم درباره مورد چه کسی لطفا می ها های هایی ام ات اش است هست بود شد ' +
  'دارم دارد داره دارن کن بده بگو یاد یادت هستی دانی دونی ' +
  'a an the and or at to on for of me my i myself is are what which who where do you know about'
).split(' '))

// Explicit variants avoid stripping a suffix from proper names like مریم.
const aliases = new Map()
for (const group of [
  'نام اسم نامم اسمم نامش اسمش name',
  'شغل شغلم شغلش job',
  'زبان زبانم زبانش language',
  'دوست دوستم دوستش friend',
  'همکار همکارم همکارش colleague',
  'پروژه project projects',
  'شهر شهرم شهرش city',
  'نیاز نیازم نیازش لازم needs need',
  'علاقه علایق علاقمندی interest interests',
  'ایمیل ایمیلم ایمیلش email',
]) {
  const [base, ...forms] = group.split(' ')
  for (const form of forms) aliases.set(form, base)
}

export function terms(value) {
  const words = normalize(value).replace(/[آأإ]/gu, 'ا').match(/[\p{L}\p{N}]+/gu) ?? []
  return new Set(words.filter(word => !ignored.has(word)).map(word => aliases.get(word) ?? word))
}

export function entityKey(type, value) {
  const name = normalize(value)
  if (type === 'person' && /^(خودم|me|myself|i)$/u.test(name)) return 'person:من'
  return type + ':' + name
}
