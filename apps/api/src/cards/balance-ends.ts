import type { ChatBalanceEnds } from '@dv-lab/contracts'
import { MARK_LOOKBACK_DAYS, addDays, balanceRunsOut, lessonDay, startOfLessonDay } from '@dv-lab/core'
import type { DbExecutor } from '@dv-lab/db'

import { readWindowBlocks } from '../schedule/window-blocks.ts'
import type { CardReadContext } from './card-facts.ts'

const BALANCE_ENDS_DAYS = 366

export type BalanceSource = { id: string; balanceMinutes: number | null; openingOn: string | null }

export async function readBalanceEnds(
	executor: DbExecutor,
	context: CardReadContext,
	cards: readonly BalanceSource[]
): Promise<Map<string, ChatBalanceEnds>> {
	const counted = cards.filter(
		(card): card is BalanceSource & { balanceMinutes: number; openingOn: string } =>
			card.balanceMinutes !== null && card.openingOn !== null
	)
	const ends = new Map<string, ChatBalanceEnds>()
	if (counted.length === 0) return ends
	const zone = context.defaultTimeZone
	const today = lessonDay(context.now, zone)
	const earliest = addDays(today, -MARK_LOOKBACK_DAYS)
	const opening = counted.reduce((first, card) => (card.openingOn < first ? card.openingOn : first), today)
	const from = startOfLessonDay(opening > earliest ? opening : earliest, zone)
	const to = startOfLessonDay(addDays(today, BALANCE_ENDS_DAYS), zone)
	const window = await readWindowBlocks(executor, context, { from, to, studentIds: counted.map((card) => card.id) })
	for (const card of counted) {
		const lessons = window.blocks
			.filter((block) => block.studentId === card.id && block.movedTo === null && block.outcome === 'planned')
			.map((block) => ({ startsAt: new Date(block.startsAt), durationMinutes: block.durationMinutes, ref: block.ref }))
		const result = balanceRunsOut(card.balanceMinutes, card.openingOn, lessons, zone)
		if (result.kind !== 'on') {
			ends.set(card.id, { state: result.kind })
			continue
		}
		const { startsAt, ref } = result.lesson
		ends.set(card.id, { state: 'on', date: lessonDay(startsAt, zone), startsAt: startsAt.toISOString(), ref })
	}
	return ends
}
