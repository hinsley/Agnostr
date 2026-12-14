import { useId } from 'react'

export function ComputerIcon({ phone = false, pair = false }: { phone?: boolean; pair?: boolean }) {
  const id = useId()
  const screen = (x: number, y: number, width: number, height: number) => (
    <svg x={x} y={y} width={width} height={height} viewBox="0 0 100 70" preserveAspectRatio="none">
      <rect width="100" height="70" fill={`url(#${id}-sky)`} />
      <path d="M0 0H94C65 7 61 36 0 53Z" fill="white" opacity=".19" />
      <path d="M0 59C62 47 65 13 100 10V70H0Z" fill={`url(#${id}-wave)`} />
      <path d="M18 70C64 60 76 31 100 32V70Z" fill="#061738" opacity=".45" />
      <path d="M48 70C79 63 87 46 100 44V70Z" fill="currentColor" opacity=".65" />
    </svg>
  )
  return (
    <svg className="ag-computer-art" viewBox={pair ? '0 0 124 94' : '0 0 110 94'} fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={id + '-sky'} x2=".62" y2="1">
          <stop stopColor="white" />
          <stop offset=".46" stopColor="currentColor" />
          <stop offset="1" stopColor="#112750" />
        </linearGradient>
        <linearGradient id={id + '-wave'} x2="1" y2=".25">
          <stop stopColor="#15264e" />
          <stop offset="1" stopColor="currentColor" />
        </linearGradient>
        <linearGradient id={id + '-metal'} x2="0" y2="1">
          <stop stopColor="#88929f" />
          <stop offset=".46" stopColor="#c1c8d4" />
          <stop offset="1" stopColor="#7f8999" />
        </linearGradient>
      </defs>
      {!phone && <>
        <path d="M44 67H66L68 82H77Q79 82 79 85H31Q31 82 33 82H42Z" fill={`url(#${id}-metal)`} />
        <rect x="2" y="6" width="106" height="67" rx="6" fill="#161a22" stroke="#9ca6b6" strokeWidth="1.7" />
        {screen(6, 10, 98, 59)}
        <path d="M3 67H107V68Q107 73 102 73H8Q3 73 3 68Z" fill={`url(#${id}-metal)`} />
      </>}
      {(phone || pair) && <g transform={phone ? 'translate(30 2) scale(1.4)' : 'translate(86 27)'}>
        <rect x="-1" width="37" height="64" rx="7" fill="#161a22" stroke="#b5bdc9" strokeWidth="1.6" />
        {screen(2, 4, 31, 56)}
        <rect x="12" y="5" width="11" height="3" rx="1.5" fill="#141825" />
        <path d="M12 58H23" stroke="white" strokeWidth="1.5" strokeLinecap="round" />
      </g>}
    </svg>
  )
}

export function PersonalCloudIcon() {
  const id = useId()
  return (
    <svg className="ag-cloud-art" viewBox="0 0 58 44" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2=".24" y2="1">
          <stop stopColor="#fff" />
          <stop offset=".7" stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".78" />
        </linearGradient>
      </defs>
      <path d="M14 39A12.5 12.5 0 0 1 13 14A16.5 16.5 0 0 1 44.7 16A11.5 11.5 0 1 1 45 39Z"
        fill={`url(#${id})`} />
      <path d="M2 29C12 36 24 34 35 28S52 22 56 25A11.5 11.5 0 0 1 45 39H14Q4 39 2 29Z"
        fill="currentColor" opacity=".6" />
    </svg>
  )
}
