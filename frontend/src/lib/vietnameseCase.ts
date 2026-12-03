export type ChangeCaseMode = 'sentence' | 'lower' | 'upper' | 'title' | 'toggle'

export const CHANGE_CASE_OPTIONS: Array<{
  mode: ChangeCaseMode
  badge: string
  label: string
  sample: string
}> = [
  {
    mode: 'sentence',
    badge: 'Aa',
    label: 'Viết hoa đầu câu',
    sample: 'Câu ví dụ.',
  },
  {
    mode: 'lower',
    badge: 'ab',
    label: 'chữ thường',
    sample: 'chữ thường',
  },
  {
    mode: 'upper',
    badge: 'AB',
    label: 'CHỮ IN HOA',
    sample: 'CHỮ IN HOA',
  },
  {
    mode: 'title',
    badge: 'Ab',
    label: 'Viết Hoa Mỗi Từ',
    sample: 'Viết Hoa Mỗi Từ',
  },
  {
    mode: 'toggle',
    badge: 'aB',
    label: 'đẢO nGƯỢC kIỂU cHỮ',
    sample: 'đẢO nGƯỢC',
  },
]

/**
 * Vietnamese-safe Unicode case conversion (handles đ/Đ, ă/Ă, â/Â, ê/Ê, ô/Ô, ơ/Ơ, ư/Ư and all tone marks).
 */
export function transformVietnameseCase(
  text: string,
  mode: ChangeCaseMode,
): string {
  if (!text) return text
  switch (mode) {
    case 'lower':
      return text.toLocaleLowerCase('vi-VN')
    case 'upper':
      return text.toLocaleUpperCase('vi-VN')
    case 'title':
      return text.replace(/\p{L}[\p{L}\p{M}]*/gu, (word) => {
        const chars = Array.from(word)
        if (chars.length === 0) return word
        return (
          chars[0].toLocaleUpperCase('vi-VN') +
          chars.slice(1).join('').toLocaleLowerCase('vi-VN')
        )
      })
    case 'sentence': {
      const lowered = text.toLocaleLowerCase('vi-VN')
      return lowered.replace(
        /(^|[\n]+[\s“"‘'«(\[—–-]*|[.!?…]+[\s”"’'»)\]]*[\s“"‘'«(\[—–-]*)(\p{L})/gu,
        (_m, prefix: string, letter: string) =>
          prefix + letter.toLocaleUpperCase('vi-VN'),
      )
    }
    case 'toggle':
      return Array.from(text)
        .map((ch) => {
          const upper = ch.toLocaleUpperCase('vi-VN')
          const lower = ch.toLocaleLowerCase('vi-VN')
          if (upper === lower) return ch
          return ch === upper ? lower : upper
        })
        .join('')
  }
}
