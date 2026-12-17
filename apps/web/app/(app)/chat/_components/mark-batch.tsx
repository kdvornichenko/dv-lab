'use client'

import { useEffect, useRef, useState } from 'react'

import { Check, ChevronDown, ChevronUp, Info, TriangleAlert, Undo2, UserX } from 'lucide-react'

import { Panel } from '@/components/app/layout-parts'
import { useSecondZone } from '@/components/app/time-zone-picker'
import { Banner, BannerDescription, BannerTitle } from '@/components/ui/banner'
import { Button } from '@/components/ui/button'
import { markHelp, markLabel } from '@/lib/lesson-mark-text'
import { mainWhen, yearInZone } from '@/lib/schedule-format'
import { cn } from '@/lib/utils'

import type { ChatActionResultBlock, ChatMarkBatchBlock, ChatMarkBatchItem } from '@dv-lab/contracts'

import { UNDO_CONFLICT } from './action-result'
import { Spinner, TOUCH, lessonsText } from './change-proposal'
import { refusalNotice } from './refusal-notice'

const VISIBLE = 3

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`
}

function when(startsAt: string | undefined, zone: string | undefined, secondZone: string | null): string | null {
	if (startsAt === undefined || zone === undefined) return null
	return mainWhen(new Date(startsAt), zone, secondZone, yearInZone(new Date(), zone))
}

function rowName(result: ChatActionResultBlock, secondZone: string | null): string {
	const at = when(result.lessonStartsAt, result.timeZone, secondZone)
	const mark = markLabel(result.mark ?? 'done')
	return [result.studentName, at, mark].filter((part) => part !== null).join(', ')
}

function deductedLine(results: readonly ChatActionResultBlock[]): string {
	const done = results.filter((result) => result.mark !== 'no_show').length
	const noShow = results.length - done
	const counts = [done > 0 ? `${done} Done` : null, noShow > 0 ? `${noShow} No-show` : null]
		.filter((part) => part !== null)
		.join(', ')
	const hundredths = results.reduce(
		(sum, result) =>
			result.effect?.kind === 'deducts' && result.lessonMinutes !== undefined && result.lessonMinutes > 0
				? sum + Math.round((result.effect.minutes * 100) / result.lessonMinutes)
				: sum,
		0
	)
	const total = hundredths > 0 ? `${lessonsText(hundredths)} deducted in total.` : 'Deducts nothing.'
	return `${counts}. ${total}`
}

function MarkWord({ result }: { result: ChatActionResultBlock }) {
	const Icon = result.mark === 'no_show' ? UserX : Check
	return (
		<span className="flex shrink-0 items-center gap-1 text-caption text-foreground">
			<Icon size={14} aria-hidden />
			{markLabel(result.mark ?? 'done')}
		</span>
	)
}

function MarkedRow({
	result,
	busy,
	secondZone,
	onUndo,
}: {
	result: ChatActionResultBlock
	busy: boolean
	secondZone: string | null
	onUndo: (actionId: string) => Promise<void>
}) {
	const at = when(result.lessonStartsAt, result.timeZone, secondZone)
	const undone = result.undo === 'done'
	const pending = result.undo === 'pending'
	const zone = result.timeZone ?? 'UTC'
	const help =
		result.effect === undefined || result.lessonMinutes === undefined
			? null
			: markHelp(result.effect, result.lessonMinutes, null, zone)
	const line = undone
		? [at === null ? null : `${at}.`, `Back to ${markLabel(result.before ?? 'none')}.`]
		: [at === null ? null : `${at}.`, help]
	return (
		<li
			data-slot="mark-batch-item"
			data-undo={result.undo}
			className={cn('flex flex-col gap-0.5 border-b border-border py-2.5', undone && 'opacity-60')}
		>
			<div className="flex items-center gap-2">
				<p className="min-w-0 flex-1 text-body font-medium wrap-anywhere text-foreground">{result.studentName}</p>
				{undone ? (
					<span className="flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
						<Undo2 size={14} aria-hidden />
						Undone
					</span>
				) : (
					<MarkWord result={result} />
				)}
				{result.undo === 'available' || pending ? (
					<Button
						variant="ghost"
						size="icon-compact"
						className="shrink-0 pointer-coarse:size-11"
						disabled={busy}
						aria-busy={pending}
						aria-label={`Undo: ${rowName(result, secondZone)}`}
						title={`Undo: ${rowName(result, secondZone)}`}
						onClick={() => void onUndo(result.actionId)}
					>
						{pending ? <Spinner /> : <Undo2 aria-hidden />}
					</Button>
				) : null}
				{result.undo === 'stale' ? <Info size={14} aria-hidden className="shrink-0 text-info" /> : null}
			</div>
			<p className="text-caption wrap-anywhere text-muted-foreground tabular-nums">
				{line.filter((part) => part !== null).join(' ')}
			</p>
			{result.undo === 'stale' ? <p className="text-caption text-muted-foreground">{UNDO_CONFLICT}</p> : null}
		</li>
	)
}

function NotMarkedRow({
	item,
	secondZone,
}: {
	item: Extract<ChatMarkBatchItem, { state: 'not_marked' }>
	secondZone: string | null
}) {
	const at = when(item.lessonStartsAt, item.timeZone, secondZone)
	const reason =
		item.reason === 'ambiguous'
			? 'More than one lesson matches. Mark it in Today.'
			: item.reason === 'not_found'
				? 'No started lesson at this time.'
				: refusalNotice(
						{
							type: 'refused',
							code: item.reason,
							kind: 'mark',
							...(item.lessonStartsAt === undefined ? {} : { lessonStartsAt: item.lessonStartsAt }),
							...(item.timeZone === undefined ? {} : { timeZone: item.timeZone }),
						},
						secondZone
					).title
	return (
		<li
			data-slot="mark-batch-item"
			data-state="not_marked"
			className="flex flex-col gap-0.5 border-b border-border py-2.5"
		>
			<div className="flex items-center gap-2">
				<p className="min-w-0 flex-1 text-body font-medium wrap-anywhere text-foreground">{item.studentName}</p>
				<span className="flex shrink-0 items-center gap-1 text-caption text-foreground">
					<TriangleAlert size={14} aria-hidden className="text-warning" />
					Not marked
				</span>
			</div>
			<p className="text-caption wrap-anywhere text-muted-foreground tabular-nums">
				{at === null ? reason : `${at}. ${reason}`}
			</p>
		</li>
	)
}

export function MarkBatch({
	block,
	onUndo,
}: {
	block: ChatMarkBatchBlock
	onUndo: (actionId: string) => Promise<void>
}) {
	const firstZone = block.items.find((item) => item.state === 'marked')?.result.timeZone ?? null
	const [secondZone] = useSecondZone(firstZone)
	const [open, setOpen] = useState(false)
	const [undoingAll, setUndoingAll] = useState(false)
	const status = useRef<HTMLDivElement>(null)
	const results = block.items.flatMap((item) => (item.state === 'marked' ? [item.result] : []))
	const pending = results.some((result) => result.undo === 'pending')
	const previous = useRef(pending)
	const busy = pending || undoingAll
	const undoable = results.filter((result) => result.undo === 'available')
	const undone = results.filter((result) => result.undo === 'done').length
	const stale = results.filter((result) => result.undo === 'stale').length
	const kept = results.length - undone
	const failed = block.items.length - results.length
	const listId = `marks-${results[0]?.actionId ?? 'batch'}`

	useEffect(() => {
		if (previous.current && !pending) status.current?.focus()
		previous.current = pending
	}, [pending])

	if (results.length === 0)
		return (
			<Banner status="error" role="alert" data-slot="chat-mark-batch" data-state="none">
				<BannerTitle>Could not save the marks. Nothing was changed.</BannerTitle>
				<BannerDescription>Try again, or mark the lessons in Today.</BannerDescription>
			</Banner>
		)

	const undoAll = async () => {
		if (busy) return
		setUndoingAll(true)
		for (const result of undoable) await onUndo(result.actionId)
		setUndoingAll(false)
	}

	const allUndone = kept === 0
	const settledAll = undoable.length === 0 && undone > 0 && kept === stale
	const title =
		allUndone || settledAll
			? `${plural(undone, 'mark', 'marks')} undone.`
			: failed > 0
				? `${kept} of ${block.items.length} lessons marked.`
				: `${plural(kept, 'lesson', 'lessons')} marked.`
	const caption = allUndone
		? `The ${plural(undone, 'lesson is', 'lessons are')} back to how they were before. Nothing is deducted for them.`
		: settledAll
			? `${plural(stale, 'lesson', 'lessons')} changed after your action and ${stale === 1 ? 'keeps its mark' : 'keep their marks'}.`
			: [
					deductedLine(results.filter((result) => result.undo !== 'done')),
					undone > 0 ? `${undone} undone.` : null,
					failed > 0 ? `${plural(failed, 'lesson was', 'lessons were')} not marked.` : null,
				]
					.filter((part) => part !== null)
					.join(' ')
	const many = block.items.length > VISIBLE
	const shown = many && !open ? block.items.slice(0, VISIBLE) : block.items

	return (
		<Panel>
			<div
				ref={status}
				role="status"
				tabIndex={-1}
				aria-busy={busy}
				data-slot="chat-mark-batch"
				className="flex flex-col gap-2 px-4 py-3 outline-none"
			>
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
					<span className="flex shrink-0 text-muted-foreground" aria-hidden>
						{allUndone || settledAll ? <Undo2 size={16} /> : <Check size={16} />}
					</span>
					<p className="min-w-0 flex-1 text-body font-semibold text-foreground">{title}</p>
					{undoable.length > 0 || undoingAll ? (
						<Button
							variant="secondary"
							size="compact"
							className={cn(TOUCH, 'max-sm:ml-6 max-sm:basis-auto')}
							leadingIcon={undoingAll ? Spinner : Undo2}
							disabled={busy}
							aria-busy={undoingAll}
							aria-label={undoingAll ? undefined : `Undo all ${plural(undoable.length, 'mark', 'marks')}`}
							onClick={() => void undoAll()}
						>
							{undoingAll ? 'Undoing…' : 'Undo all'}
						</Button>
					) : null}
				</div>
				<p className="pl-6 text-caption text-muted-foreground tabular-nums">{caption}</p>
				{allUndone ? null : (
					<>
						<div className="pl-6">
							<ul id={listId} className="border-t border-border">
								{shown.map((item, index) =>
									item.state === 'marked' ? (
										<MarkedRow
											key={item.result.actionId}
											result={item.result}
											busy={busy}
											secondZone={secondZone}
											onUndo={onUndo}
										/>
									) : (
										<NotMarkedRow key={`not-marked-${index}`} item={item} secondZone={secondZone} />
									)
								)}
							</ul>
						</div>
						{many ? (
							<div className="pl-6">
								<Button
									variant="secondary"
									size="compact"
									className={cn('text-caption text-muted-foreground', TOUCH)}
									trailingIcon={open ? ChevronUp : ChevronDown}
									aria-expanded={open}
									aria-controls={listId}
									onClick={() => setOpen((value) => !value)}
								>
									{open ? 'Show fewer lessons' : `Show all ${block.items.length} lessons`}
								</Button>
							</div>
						) : null}
					</>
				)}
			</div>
		</Panel>
	)
}
