const STAR =
	'M120.0 34.0 L150.0 84.7 L207.5 97.6 L168.5 141.8 L174.1 200.4 L120.0 177.0 L65.9 200.4 L71.5 141.8 L32.5 97.6 L90.0 84.7 Z'

export function StarMark() {
	return (
		<svg viewBox="16 18 208 208" className="size-5 shrink-0" aria-hidden>
			<defs>
				<linearGradient id="star-mark-body" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0" style={{ stopColor: 'var(--star-top)' }} />
					<stop offset="1" style={{ stopColor: 'var(--star-bottom)' }} />
				</linearGradient>
			</defs>
			<path d={STAR} fill="var(--star-edge)" stroke="var(--star-edge)" strokeWidth="30" strokeLinejoin="round" />
			<path
				d={STAR}
				fill="url(#star-mark-body)"
				stroke="url(#star-mark-body)"
				strokeWidth="14"
				strokeLinejoin="round"
			/>
		</svg>
	)
}
