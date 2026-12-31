import { describe, expect, it } from 'vitest'
import {
  copyProgress,
  formatBytes,
  formatBytesOf,
  formatCount,
  formatDuration,
  formatElapsed,
  formatEtaRange,
  formatList,
  formatWhen,
  formatSpeed,
  isFullPath,
  isRootPath,
  isValidMac,
  parseList,
  plural,
  relativePath,
  secondsLeft,
  splitSpeed,
} from './format'

describe('formatWhen', () => {
  const today = new Date(2026, 9, 23, 21, 0)
  it('names today and yesterday', () => {
    expect(formatWhen('2026-10-23 20:09:07', today)).toBe('today 20:09')
    expect(formatWhen('2026-10-22 08:05:00', today)).toBe('yesterday 08:05')
  })

  it('gives the date otherwise, with the year only when it is not this one', () => {
    expect(formatWhen('2026-09-28 10:55:56', today)).toBe('28 Sept 10:55')
    expect(formatWhen('2025-12-31 23:59:59', today)).toBe('31 Dec 2025 23:59')
    expect(formatWhen('not a date', today)).toBe('not a date')
  })
})

describe('counts', () => {
  it('groups thousands and picks the singular for one', () => {
    expect(formatCount(12345)).toBe('12,345')
    expect(plural(1, 'file')).toBe('1 file')
    expect(plural(0, 'file')).toBe('0 files')
    expect(plural(2048, 'file or folder', 'files or folders')).toBe('2,048 files or folders')
  })
})

describe('formatElapsed', () => {
  it('keeps a tenth of a second while short, then minutes and hours', () => {
    expect(formatElapsed(420)).toBe('0.4 s')
    expect(formatElapsed(42_900)).toBe('42 s')
    expect(formatElapsed(185_000)).toBe('3 min 05 s')
    expect(formatElapsed(3_720_000)).toBe('1 h 02 min')
    expect(formatElapsed(-5)).toBe('0.0 s')
  })
})

describe('relativePath', () => {
  it('drops the part every path of the source shares', () => {
    expect(relativePath('C:\\Photos', 'C:\\Photos\\2026\\app\\')).toBe('…\\2026\\app')
    expect(relativePath('C:\\Photos\\', 'c:\\photos\\x')).toBe('…\\x')
  })

  it('reads a source typed with forward slashes as robocopy prints it', () => {
    expect(relativePath('D:/Photos/', 'D:\\Photos\\2026\\a.jpg')).toBe('…\\2026\\a.jpg')
    expect(relativePath(' //nas/share/Photos', '\\\\nas\\share\\Photos\\a.jpg')).toBe('…\\a.jpg')
  })

  it('leaves other paths whole', () => {
    expect(relativePath('C:\\Photos', 'C:\\Photos2\\x')).toBe('C:\\Photos2\\x')
    expect(relativePath('C:\\Photos', 'C:\\Photos\\')).toBe('C:\\Photos\\')
  })
})

describe('isRootPath', () => {
  it('spots a drive or share root, however it is written', () => {
    for (const p of ['D:\\', 'd:', '\\\\nas\\copy', '\\\\nas\\share\\', '//nas/share']) {
      expect(isRootPath(p), p).toBe(true)
    }
  })

  it('leaves folders inside them alone', () => {
    for (const p of ['D:\\Backups', '\\\\nas\\copy\\Photos', '\\\\nas', '']) {
      expect(isRootPath(p), p).toBe(false)
    }
  })
})

describe('isFullPath', () => {
  it('takes a drive path or a network share', () => {
    for (const p of ['D:\\', 'D:/Backups', '  C:\\Photos ', '\\\\nas\\share', '//nas/share/x']) {
      expect(isFullPath(p), p).toBe(true)
    }
  })

  it('rejects what Windows would resolve against another folder', () => {
    for (const p of ['\\nas\\share', 'backup', 'D:backup', 'D:', '\\\\nas', '']) {
      expect(isFullPath(p), p).toBe(false)
    }
  })
})

describe('copyProgress', () => {
  it('averages the share of bytes and of files done', () => {
    // 50 small files of 56 done, but almost none of the bytes.
    expect(copyProgress(341, 240_000_000, 50, 56)).toBeCloseTo(0.446, 3)
    expect(copyProgress(100, 100, 4, 4)).toBe(1)
  })

  it('uses whichever total is known', () => {
    expect(copyProgress(0, 0, 3, 4)).toBe(0.75)
    expect(copyProgress(50, 100, 0, 0)).toBe(0.5)
    expect(copyProgress(0, 0, 0, 0)).toBe(0)
  })
})

describe('secondsLeft', () => {
  it('extrapolates the pace of the window', () => {
    // 10% more in 10 s, 50% left: 50 s.
    const samples = [
      { tMs: 0, progress: 0.3 },
      { tMs: 10_000, progress: 0.4 },
      { tMs: 20_000, progress: 0.5 },
    ]
    expect(secondsLeft(samples, 10_000)).toBeCloseTo(50, 6)
    expect(secondsLeft(samples, 60_000)).toBeCloseTo(50, 6)
  })

  it('reads a run of small files as progress, unlike bytes alone', () => {
    // Robocopy's 50 notes (341 B of 240 MB) in the first second: the bytes
    // pace gave 313 h; the mixed one gives about a second.
    const at = (tMs: number, bytes: number, files: number) => ({
      tMs,
      progress: copyProgress(bytes, 240_000_000, files, 56),
    })
    expect(secondsLeft([at(0, 0, 0), at(1000, 341, 50)], 10_000)).toBeLessThan(2)
  })

  it('has no answer without a pace', () => {
    expect(secondsLeft([], 10_000)).toBe(0)
    expect(secondsLeft([{ tMs: 0, progress: 0.2 }], 10_000)).toBe(0)
    expect(
      secondsLeft(
        [
          { tMs: 0, progress: 0.2 },
          { tMs: 5000, progress: 0.2 },
        ],
        10_000,
      ),
    ).toBe(0)
  })
})

describe('formatBytes', () => {
  it('uses whole bytes below 1 KB', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(999)).toBe('999 B')
  })

  it('steps up a unit every 1024', () => {
    expect(formatBytes(1024)).toBe('1.00 KB')
    expect(formatBytes(1024 * 1024)).toBe('1.00 MB')
    expect(formatBytes(1024 ** 3)).toBe('1.00 GB')
    expect(formatBytes(1024 ** 4)).toBe('1.00 TB')
  })

  it('uses two decimals below 10 and one above', () => {
    expect(formatBytes(1536)).toBe('1.50 KB')
    expect(formatBytes(1024 * 15)).toBe('15.0 KB')
  })

  it('stops at TB however big the number gets', () => {
    expect(formatBytes(1024 ** 5)).toBe('1024.0 TB')
  })

  it('treats impossible values as zero', () => {
    expect(formatBytes(-1)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
  })
})

describe('formatSpeed', () => {
  it('adds the per-second unit', () => {
    expect(formatSpeed(1024 * 1024)).toBe('1.00 MB/s')
    expect(formatSpeed(0)).toBe('0 B/s')
  })
})

describe('formatDuration', () => {
  it('always gives two-digit hh:mm:ss', () => {
    expect(formatDuration(0)).toBe('00:00:00')
    expect(formatDuration(5)).toBe('00:00:05')
    expect(formatDuration(65)).toBe('00:01:05')
    expect(formatDuration(3661)).toBe('01:01:01')
  })

  it('does not round partial seconds up', () => {
    expect(formatDuration(1.9)).toBe('00:00:01')
  })

  it('goes past 24 h without resetting the hour count', () => {
    expect(formatDuration(90000)).toBe('25:00:00')
  })

  it('treats impossible values as zero', () => {
    expect(formatDuration(-10)).toBe('00:00:00')
    expect(formatDuration(Number.NaN)).toBe('00:00:00')
  })
})

describe('formatEtaRange', () => {
  it('promises no precision below half a minute', () => {
    expect(formatEtaRange(5, 20)).toBe('less than 30 s')
  })

  it('collapses the range when both ends round the same', () => {
    expect(formatEtaRange(120, 130)).toBe('2 min')
  })

  it('shows a range when the ends differ', () => {
    expect(formatEtaRange(120, 300)).toBe('2–5 min')
  })

  it('switches to hours and minutes past one hour', () => {
    expect(formatEtaRange(3600, 3600)).toBe('1 h')
    expect(formatEtaRange(3900, 3900)).toBe('1 h 5 min')
    expect(formatEtaRange(3600, 7200)).toBe('1–2 h')
  })

  it('avoids a rounded "0 min" on very short stretches', () => {
    expect(formatEtaRange(20, 40)).toBe('<1 min–1 min')
  })
})

describe('parseList', () => {
  it('splits on any run of spaces', () => {
    expect(parseList('  .git   node_modules ')).toEqual(['.git', 'node_modules'])
    expect(parseList('')).toEqual([])
  })

  it('keeps a quoted entry with spaces whole', () => {
    expect(parseList('.git "System Volume Information" *.tmp')).toEqual([
      '.git',
      'System Volume Information',
      '*.tmp',
    ])
  })

  it('reads a quote still being typed up to the end', () => {
    expect(parseList('.git "System Vol')).toEqual(['.git', 'System Vol'])
  })

  it('round-trips with formatList', () => {
    const items = ['.git', 'System Volume Information', '$RECYCLE.BIN']
    expect(formatList(items)).toBe('.git "System Volume Information" $RECYCLE.BIN')
    expect(parseList(formatList(items))).toEqual(items)
  })
})

describe('isValidMac', () => {
  it('accepts the separators the backend accepts', () => {
    expect(isValidMac('AA:BB:CC:DD:EE:FF')).toBe(true)
    expect(isValidMac('aa-bb-cc-dd-ee-ff')).toBe(true)
    expect(isValidMac(' aabbccddeeff ')).toBe(true)
  })

  it('rejects empty, short and non-hex values', () => {
    expect(isValidMac('')).toBe(false)
    expect(isValidMac('AA:BB:CC')).toBe(false)
    expect(isValidMac('AA:BB:CC:DD:EE:GG')).toBe(false)
  })
})

describe('sizes set side by side', () => {
  it('gives the part in the unit of the whole', () => {
    const GB = 1024 ** 3
    expect(formatBytesOf(6.5 * GB, 19.9 * GB)).toEqual(['6.5', '19.9 GB'])
    expect(formatBytesOf(4 * GB, 6.2 * GB)).toEqual(['4.00', '6.20 GB'])
    expect(formatBytesOf(300 * 1024 ** 2, 2 * GB)).toEqual(['0.29', '2.00 GB'])
    expect(formatBytesOf(0, 0)).toEqual(['0', '0 B'])
  })
  it('splits a speed from its unit', () => {
    expect(splitSpeed(102.7 * 1024 ** 2)).toEqual(['102.7', 'MB/s'])
    expect(splitSpeed(0)).toEqual(['0', 'B/s'])
  })
})

describe('formatBytes at the edge of a unit', () => {
  it('never shows 1024 of a smaller unit', () => {
    expect(formatBytes(1024 ** 2 - 1)).toBe('1.00 MB')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1023.9 * 1024)).toBe('1023.9 KB')
    expect(formatBytesOf(1024 ** 3 / 2, 1024 ** 3 - 1)).toEqual(['0.50', '1.00 GB'])
  })
})
