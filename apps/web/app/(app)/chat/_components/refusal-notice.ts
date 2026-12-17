import { HISTORY_FAILED, LESSON_DONE_LINE, READ_ISSUES } from '@/components/app/google-calendar-state'
import { mainWhen, yearInZone } from '@/lib/schedule-format'

import type { ChatRefusedBlock } from '@dv-lab/contracts'

type Notice = { tone: 'info' | 'warning'; title: string; line?: string; settings?: boolean }

const CALENDAR_STILL = 'Marks, notes and comments still work.'

export function refusalNotice(block: ChatRefusedBlock, secondZone: string | null): Notice {
	switch (block.code) {
		case 'lesson_done':
			return {
				tone: 'info',
				title: LESSON_DONE_LINE,
				line: 'Set the mark to Scheduled first, then ask again.',
			}
		case 'lesson_not_started': {
			const zone = block.timeZone
			const at = block.lessonStartsAt ? new Date(block.lessonStartsAt) : null
			const line =
				at !== null && zone !== undefined
					? `This lesson is on ${mainWhen(at, zone, secondZone, yearInZone(new Date(), zone))}.`
					: undefined
			if (block.kind === 'comment')
				return { tone: 'info', title: 'Comments can be added once the lesson has started.', line }
			return { tone: 'info', title: 'You can mark a lesson once it has started.', line }
		}
		case 'outside_sync_window':
			return {
				tone: 'info',
				title: READ_ISSUES.outside_sync_window,
				line: CALENDAR_STILL,
			}
		case 'range_load_failed':
			return { tone: 'warning', title: HISTORY_FAILED, line: 'Ask again in a moment.' }
		case 'connection_required':
			return {
				tone: 'info',
				title: READ_ISSUES.connection_required,
				line: CALENDAR_STILL,
				settings: true,
			}
		case 'command_pending':
			return { tone: 'info', title: READ_ISSUES.command_pending }
		case 'calendar_unavailable':
			return {
				tone: 'info',
				title: READ_ISSUES.provider_unavailable,
			}
		case 'series_marked':
			return {
				tone: 'info',
				title: 'This series has marked lessons on or after that date, so it cannot move from there.',
				line: 'Lessons with a mark or a comment stay where they are. Choose a later date, or move one lesson.',
			}
		case 'lesson_changed':
			return {
				tone: 'warning',
				title: 'This lesson changed after you asked. Nothing was changed.',
				line: 'Ask again to use its current time.',
			}
		case 'mention_stale':
			return { tone: 'warning', title: 'This student is no longer available. Choose a student again.' }
		case 'out_of_phase':
			return { tone: 'info', title: 'This change is not available in chat yet. Use the existing screen.' }
		case 'budget_reached':
			return { tone: 'info', title: 'Chat is paused because its monthly budget has been reached.' }
		case 'budget_insufficient':
			return { tone: 'info', title: 'Not enough budget for this request.' }
		case 'not_found':
			return block.kind === 'note'
				? { tone: 'warning', title: 'This student is no longer available. Choose a student again.' }
				: { tone: 'warning', title: 'Could not find this lesson. Nothing was changed.' }
		case 'credits_unavailable':
			return {
				tone: 'info',
				title: 'API credits unavailable',
				line: 'The API account cannot admit this request. Check its billing status.',
			}
		case 'model_refused':
			return {
				tone: 'info',
				title: 'The assistant declined to answer this request.',
				line: 'Try asking in other words.',
			}
		case 'command_unavailable':
			return { tone: 'info', title: 'This command is not available.' }
		case 'command_too_large':
			return { tone: 'info', title: 'This command needs too many tools. Edit it in Settings.' }
		case 'command_rejected':
			return { tone: 'info', title: 'The model rejected this command. Check its blocks in Settings.' }
		case 'model_unavailable':
		case 'provider_unavailable':
			return { tone: 'info', title: 'Model settings are unavailable. Refresh before sending.' }
	}
}
