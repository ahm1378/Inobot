import React from 'react'
import './avatar.css'

const shapes = [
  'M32 1a31 31 0 1 1 0 62 31 31 0 1 1 0-62',
  'M13 8Q17 0 24 3L44 11Q49 13 51 18L62 41Q65 49 56 53L21 62Q14 64 11 57L2 36Q-1 30 3 24Z',
  'M3 35C-2 17 13 3 29 7Q43 1 51 15C69 23 67 45 48 51Q36 63 23 58C8 64 -3 49 3 35Z',
  'M11 9Q14 -1 24 2L44 11C62 18 65 38 55 51C44 67 22 67 10 54C2 45 2 36 6 24Z',
  'M6 13L41 3Q47 1 50 7L63 43Q65 49 58 51L22 62Q16 64 13 57L1 22Q-1 15 6 13Z',
]
const colors = ['#905afb','#949494','#f7950a','#0dbf71','#a46c3a','#f04450','#368bed','#db629f']
const defaults = new Map([
  ['assistant',['var(--assistant-color,currentColor)',0]],
  ['researcher',[colors[0],0]],
  ['developer',[colors[1],1]],
  ['writer',[colors[2],3]],
])

export function Avatar({ id, role, name = '', status, big = false }) {
  let seed = 0
  for (const letter of String(id||name)) seed = (Math.imul(seed, 31) + letter.codePointAt(0)) >>> 0
  const [color,index] = defaults.get(id||role) || [colors[seed % colors.length],seed % shapes.length]
  const size = big ? 68 : 36
  const [x,y,angle] = [[42,19,-33],[36,31,-25],[39,24,-24],[40,24,-24],[36,31,-24]][index]
  return <svg className={big ? 'avatar big' : 'avatar'} viewBox="0 0 64 64" width={size} height={size}
    aria-hidden="true" focusable="false" data-status={status} style={{ '--blink-gap': (5100 + seed % 2200) + 'ms' }}>
    <g className="avatar-body">
      <path d={shapes[index]} fill={color}/>
      <g transform={'translate(' + x + ' ' + y + ') rotate(' + angle + ')'}>
        <g className="avatar-gaze">
          <g className="avatar-eyes" fill={(id||role)==='assistant'?'var(--page,#fff)':'#fff'}>
            <rect x="-11" y="-8" width="7.5" height="16" rx="3.75"/>
            <rect x="7" y="-8" width="5.5" height="16" rx="2.75"/>
          </g>
        </g>
      </g>
    </g>
  </svg>
}
