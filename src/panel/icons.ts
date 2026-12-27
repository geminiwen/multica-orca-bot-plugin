// 静态 SVG 图标：只使用常量路径数据，不拼接任何外部字符串。
const SVG_NS = 'http://www.w3.org/2000/svg'

export type IconName =
  | 'brand'
  | 'link'
  | 'chevron'
  | 'plus'
  | 'trash'
  | 'refresh'
  | 'alert'
  | 'warning'
  | 'close'
  | 'account'
  | 'arrow'

const PATHS: Record<IconName, string[]> = {
  brand: ['M4 19V5l8 9 8-9v14'],
  link: [
    'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71',
    'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'
  ],
  chevron: ['M9 6l6 6-6 6'],
  plus: ['M12 5v14', 'M5 12h14'],
  trash: [
    'M3 6h18',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
    'M10 11v6',
    'M14 11v6'
  ],
  refresh: [
    'M21 12a9 9 0 1 1-2.64-6.36',
    'M21 3v6h-6'
  ],
  alert: [
    'M12 9v4',
    'M12 17h.01',
    'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'
  ],
  warning: [
    'M12 8v4',
    'M12 16h.01',
    'M22 12a10 10 0 1 1-20 0a10 10 0 0 1 20 0z'
  ],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  account: [
    'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2',
    'M12 11a4 4 0 1 0 0-8a4 4 0 0 0 0 8z'
  ],
  arrow: ['M5 12h14', 'M13 6l6 6-6 6']
}

export interface IconDocument {
  createElementNS(ns: string, tag: string): Element
}

export function createIcon(doc: IconDocument, name: IconName, size = 14, className = ''): Element {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', name === 'brand' ? '2.4' : '1.9')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const d of PATHS[name]) {
    const path = doc.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}
