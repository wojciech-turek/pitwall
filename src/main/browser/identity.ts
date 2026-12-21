/**
 * What the built-in browser tells sites it is. It is Chromium, and it says "Chrome" the way Chrome does, in both
 * places a site reads: the user agent text and the brand list (client hints). Saying it in only one of them is what
 * bot checks turn away (Cloudflare's "Verifying you are human" never ended; Google refused sign-in).
 */
export interface Identity {
  userAgent: string
  userAgentMetadata: {
    brands: { brand: string; version: string }[]
    fullVersionList: { brand: string; version: string }[]
    platform: string; platformVersion: string; architecture: string; model: string; mobile: boolean; bitness: string; wow64: boolean
  }
}

/** Chrome's own user agent text: the app's with its name and Electron's taken out, and only the major version. */
export function chromeUserAgent(ua: string): string {
  const major = /Chrome\/(\d+)/.exec(ua)?.[1]
  const head = /^(.*?\(KHTML, like Gecko\))/.exec(ua)?.[1]
  return major && head ? `${head} Chrome/${major}.0.0.0 Safari/537.36` : ua
}

/**
 * `ua` is the app's user agent, `chrome` its Chromium version (process.versions.chrome), `osVersion` the system's
 * (macOS "15.6.1"; Windows "10.0.22631", which Chrome reports as 15.0.0 from Windows 11 on).
 */
export function identity(ua: string, chrome: string, platform: string, arch: string, osVersion: string): Identity {
  const major = chrome.split('.')[0]
  const list = (v: string, grease: string): { brand: string; version: string }[] => [
    { brand: 'Not:A-Brand', version: grease }, { brand: 'Chromium', version: v }, { brand: 'Google Chrome', version: v }
  ]
  const three = (v: string): string => [...v.split('.'), '0', '0'].slice(0, 3).map((x) => String(parseInt(x, 10) || 0)).join('.')
  const os = platform === 'darwin' ? { platform: 'macOS', platformVersion: three(osVersion) }
    : platform === 'win32' ? { platform: 'Windows', platformVersion: (parseInt(osVersion.split('.')[2] ?? '0', 10) || 0) >= 22000 ? '15.0.0' : '10.0.0' }
      : { platform: 'Linux', platformVersion: '' }
  return {
    userAgent: chromeUserAgent(ua),
    userAgentMetadata: {
      brands: list(major, '24'), fullVersionList: list(chrome, '24.0.0.0'), ...os,
      architecture: arch.startsWith('arm') ? 'arm' : 'x86', model: '', mobile: false, bitness: '64', wow64: false
    }
  }
}
