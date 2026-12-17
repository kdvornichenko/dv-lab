import { and, eq, isNull, like, lte, ne, notLike, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import {
	type ChatCalendarProposalBlock,
	type ChatChangeIssue,
	type ChatChangeProposalBlock,
	type ChatBlock,
	type ChatNoteChangeBlock,
	type ChatReviewOfferBlock,
	type Currency,
	CHAT_BATCH_MAX,
	CURRENCIES,
	currencyFor,
	calendarDate,
	recordPaymentRequest,
} from '@dv-lab/contracts'
import {
	countsAfterOpening,
	creditedMinutes,
	isAfterScheduleToday,
	parseLessons,
	parseMoney,
	scheduleToday,
	suggestLessons,
} from '@dv-lab/core'
import { type Database, type DbExecutor, chatActions, chatMessages, students } from '@dv-lab/db'

import type { CalendarCommands } from '../calendar/commands.ts'
import { cardFacts } from '../cards/card-facts.ts'
import { insertPayment } from '../cards/payments.ts'
import { lockTeacherTimeContext } from '../settings/settings.ts'
import type { ActionSource, ChatContext } from './actions.ts'
import {
	type BulkMoveRequest,
	type BulkRefusal,
	checkBulk,
	confirmBulk,
	isBulkMove,
	proposeBulkMove,
} from './bulk-move.ts'
import { declineCalendarChange } from './calendar.ts'
import {
	type CardChangeRequest,
	type CardRefusal,
	type Said,
	applyCardChange,
	cardTargets,
	moneyText,
	previewCardChange,
} from './change-cards.ts'
import {
	type DeletionRefusal,
	type DeletionRequest,
	applyDeletion,
	deletionTargets,
	previewDeletion,
} from './change-deletions.ts'
import { applyNoteChange, noteTargets } from './change-notes.ts'
import { blocksOf, changeView, insertAction, noteChangeView, repliesOf, reviewOfferView } from './messages.ts'
import { type Cited, NO_CITE, messagePrefix, proposalPrefix } from './refs.ts'

type PaymentFields = {
	studentId: string
	amountText: string
	currency: Currency | null
	paidOn: string | null
	lessonsText: string | null
	note: string | null
}

type PaymentRequest = PaymentFields & { operation: 'record_payment' }

type PaymentsRequest = { operation: 'record_payments'; payments: PaymentFields[] }

type RecordPaymentChange = Extract<ChatChangeProposalBlock['change'], { operation: 'record_payment' }>

export type ChangeRequest = PaymentRequest | PaymentsRequest | CardChangeRequest | DeletionRequest | BulkMoveRequest

export type ChangeRefusal =
	| 'amount_not_in_message'
	| 'invalid_amount'
	| 'invalid_lessons'
	| 'date_in_future'
	| 'already_proposed'
	| 'source_not_found'
	| 'invalid_note'
	| 'student_not_found'
	| CardRefusal
	| DeletionRefusal
	| BulkRefusal

export type ProposeOutcome =
	{ kind: 'proposed'; block: ChatChangeProposalBlock } | { kind: 'refused'; code: ChangeRefusal; index?: number }

export type ChangeOutcome =
	| { kind: 'ok'; block: ChatChangeProposalBlock | ChatCalendarProposalBlock | ProposalBlock }
	| { kind: 'not_found' }
	| { kind: 'not_change' }

type ActionRow = typeof chatActions.$inferSelect

const paymentTarget = z.strictObject({
	operation: z.literal('record_payment'),
	studentId: z.uuid(),
	amountMinor: z.number().int(),
	currency: z.enum(CURRENCIES),
	paidOn: calendarDate,
	lessonsHundredths: z.number().int().nullable(),
	note: z.string().nullable(),
	guard: z.strictObject({
		cardRevision: z.number().int().min(1),
		timeZone: z.string(),
	}),
})

const paymentsTarget = z.strictObject({
	operation: z.literal('record_payments'),
	payments: z.array(paymentTarget).min(2).max(CHAT_BATCH_MAX),
})

type PaymentsTarget = z.infer<typeof paymentsTarget>

const reviewOfferTarget = z.strictObject({ operation: z.literal('review_offer'), studentId: z.uuid() })

const storedTarget = z.discriminatedUnion('operation', [
	paymentTarget,
	paymentsTarget,
	reviewOfferTarget,
	...cardTargets,
	...deletionTargets,
	...noteTargets,
])

const legacyTarget = paymentTarget.extend({
	guard: z.strictObject({
		lessonMinutes: z.number().int(),
		rateMinor: z.number().int().nullable(),
		rateCurrency: z.string().nullable(),
		timeZone: z.string(),
	}),
})

type PaymentTarget = z.infer<typeof paymentTarget>

const refused = (code: ChangeRefusal): ProposeOutcome => ({ kind: 'refused', code })

function flat(value: string): string {
	return value.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

function escaped(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function writtenIn(message: string, part: string): boolean {
	const piece = flat(part)
	if (piece === '') return false
	return new RegExp(`(?<![\\p{Nd}.,])${escaped(piece)}(?![\\p{Nd}]|[.,]\\p{Nd})`, 'u').test(flat(message))
}

function saidIn(message: string): Said {
	const folded = flat(message).toLocaleLowerCase()
	return {
		has: (part) => writtenIn(message, part),
		hasName: (name) => {
			const piece = flat(name).toLocaleLowerCase()
			if (piece === '') return false
			return new RegExp(`(?<![\\p{L}\\p{Nd}])${escaped(piece)}(?![\\p{L}\\p{Nd}])`, 'u').test(folded)
		},
		hasNumber: (value) => new RegExp(`(?<!\\p{Nd})${value}(?!\\p{Nd})`, 'u').test(message),
	}
}

async function teacherText(
	executor: DbExecutor,
	accountId: string,
	messageId: string,
	sourceMessage: string | null
): Promise<string | null> {
	const [current] = await executor
		.select({ conversationId: chatMessages.conversationId, body: chatMessages.body })
		.from(chatMessages)
		.where(
			and(
				eq(chatMessages.id, messageId),
				eq(chatMessages.accountId, accountId),
				eq(chatMessages.role, 'teacher'),
				isNull(chatMessages.redactedAt)
			)
		)
	if (!current) return null
	if (sourceMessage === null) return current.body
	const ref = messagePrefix(sourceMessage)
	if (ref === null) return null
	const [cited] = await executor
		.select({ body: chatMessages.body })
		.from(chatMessages)
		.where(
			and(
				eq(chatMessages.conversationId, current.conversationId),
				eq(chatMessages.accountId, accountId),
				eq(chatMessages.role, 'teacher'),
				isNull(chatMessages.redactedAt),
				like(sql`${chatMessages.id}::text`, `${ref}%`),
				lte(chatMessages.createdAt, sql`(select created_at from chat_messages where id = ${messageId})`)
			)
		)
		.limit(1)
	if (!cited) return null
	return cited.body === current.body ? current.body : `${cited.body}\n${current.body}`
}

async function supersede(
	tx: DbExecutor,
	context: ChatContext,
	source: ActionSource,
	operation: string,
	replaces: string | null
): Promise<void> {
	const named = replaces === null ? null : proposalPrefix(replaces)
	if (named === null) return
	const waiting = await tx
		.select({ id: chatActions.id, target: chatActions.target })
		.from(chatActions)
		.where(
			and(
				eq(chatActions.accountId, context.accountId),
				eq(chatActions.conversationId, source.conversationId),
				eq(chatActions.kind, 'change'),
				eq(chatActions.state, 'proposed'),
				ne(chatActions.messageId, source.messageId),
				like(sql`${chatActions.id}::text`, `${named}%`)
			)
		)
		.for('update')
	for (const row of waiting) {
		const old = storedTarget.safeParse(row.target)
		if (old.success && old.data.operation === operation)
			await settle(tx, row.id, 'refused', { kind: 'stale', issue: 'replaced' })
	}
}

async function cardOf(executor: DbExecutor, studentId: string) {
	const [row] = await executor
		.select({
			id: students.id,
			displayName: students.displayName,
			rateMinor: students.rateMinor,
			currency: students.currency,
			defaultLessonMinutes: students.defaultLessonMinutes,
			openingBalanceMinutes: students.openingBalanceMinutes,
			openingBalanceOn: students.openingBalanceOn,
			noShowDeducts: students.noShowDeducts,
			revision: students.revision,
		})
		.from(students)
		.where(eq(students.id, studentId))
	return row ?? null
}

async function alreadyProposed(
	tx: DbExecutor,
	context: ChatContext,
	source: ActionSource,
	target: PaymentTarget,
	replaces: string | null
) {
	const named = replaces === null ? null : proposalPrefix(replaces)
	const rows = await tx
		.select({ target: chatActions.target })
		.from(chatActions)
		.where(
			and(
				eq(chatActions.accountId, context.accountId),
				eq(chatActions.conversationId, source.conversationId),
				eq(chatActions.kind, 'change'),
				or(eq(chatActions.messageId, source.messageId), eq(chatActions.state, 'proposed')),
				named === null ? undefined : notLike(sql`${chatActions.id}::text`, `${named}%`)
			)
		)
	return rows.some((row) => {
		const batch = paymentsTarget.safeParse(row.target)
		const single = paymentTarget.safeParse(row.target)
		const stored = batch.success ? batch.data.payments : single.success ? [single.data] : []
		return stored.some((payment) => samePayment(payment, target))
	})
}

function samePayment(stored: PaymentTarget, target: PaymentTarget): boolean {
	return (
		stored.studentId === target.studentId &&
		stored.amountMinor === target.amountMinor &&
		stored.currency === target.currency &&
		stored.paidOn === target.paidOn &&
		stored.lessonsHundredths === target.lessonsHundredths
	)
}

type PaymentPlan =
	| { kind: 'ok'; target: PaymentTarget; change: Omit<RecordPaymentChange, 'operation'>; afterMinutes: number | null }
	| { kind: 'refused'; code: ChangeRefusal }

async function planPayment(
	tx: DbExecutor,
	context: ChatContext,
	request: PaymentFields,
	balances: Map<string, number | null>
): Promise<PaymentPlan> {
	const card = await cardOf(tx, request.studentId)
	if (card === null) return { kind: 'refused', code: 'student_not_found' }
	const currency = currencyFor(request.currency, card.currency)
	const amountMinor = parseMoney(moneyText(request.amountText), currency)
	if (amountMinor === null) return { kind: 'refused', code: 'invalid_amount' }
	const rate =
		card.rateMinor !== null && card.currency !== null ? { rateMinor: card.rateMinor, currency: card.currency } : null
	let lessonsHundredths = suggestLessons(amountMinor, currency, rate)
	if (request.lessonsText !== null) {
		lessonsHundredths = parseLessons(flat(request.lessonsText))
		if (lessonsHundredths === null) return { kind: 'refused', code: 'invalid_lessons' }
	}
	const zone = context.defaultTimeZone
	const paidOn = request.paidOn ?? scheduleToday(context.now, zone)
	if (isAfterScheduleToday(paidOn, context.now, zone)) return { kind: 'refused', code: 'date_in_future' }
	const note = recordPaymentRequest.shape.note.safeParse(request.note)
	if (!note.success) return { kind: 'refused', code: 'invalid_note' }
	const input = recordPaymentRequest.safeParse({
		studentId: card.id,
		paidOn,
		expectedDefaultTimeZone: zone,
		amountMinor,
		currency,
		lessonsHundredths,
		note: note.data,
	})
	if (!input.success) return { kind: 'refused', code: 'invalid_amount' }
	if (!balances.has(card.id))
		balances.set(card.id, (await cardFacts(tx, [card], context)).get(card.id)?.balanceMinutes ?? null)
	const balanceMinutes = balances.get(card.id) ?? null
	const credited = creditedMinutes(input.data.lessonsHundredths, card.defaultLessonMinutes)
	const counts = card.openingBalanceOn !== null && countsAfterOpening(paidOn, card.openingBalanceOn)
	const afterMinutes = balanceMinutes === null ? null : counts ? balanceMinutes + credited : balanceMinutes
	balances.set(card.id, afterMinutes)
	const target: PaymentTarget = {
		operation: 'record_payment',
		studentId: card.id,
		amountMinor: input.data.amountMinor,
		currency: input.data.currency,
		paidOn: input.data.paidOn,
		lessonsHundredths: input.data.lessonsHundredths,
		note: input.data.note,
		guard: { cardRevision: card.revision, timeZone: zone },
	}
	return {
		kind: 'ok',
		target,
		afterMinutes,
		change: {
			studentId: card.id,
			studentName: card.displayName,
			amountMinor: target.amountMinor,
			currency: target.currency,
			paidOn: target.paidOn,
			lessonsHundredths: target.lessonsHundredths,
			creditedMinutes: credited,
			lessonMinutes: card.defaultLessonMinutes,
			note: target.note,
			balanceMinutes,
			balanceAfterMinutes: afterMinutes,
			timeZone: zone,
		},
	}
}

async function preparePayment(
	tx: DbExecutor,
	context: ChatContext,
	source: ActionSource,
	request: PaymentRequest,
	cited: Cited
): Promise<ProposeOutcome> {
	const plan = await planPayment(tx, context, request, new Map())
	if (plan.kind === 'refused') return refused(plan.code)
	const target = plan.target
	if (await alreadyProposed(tx, context, source, target, cited.replaces)) return refused('already_proposed')
	await supersede(tx, context, source, 'record_payment', cited.replaces)
	await supersede(tx, context, source, 'record_payments', cited.replaces)
	const actionId = await insertAction(tx, {
		accountId: context.accountId,
		...source,
		kind: 'change',
		state: 'proposed',
		target,
		result: { kind: 'proposed' },
	})
	return {
		kind: 'proposed',
		block: {
			type: 'change_proposal',
			actionId,
			state: 'proposed',
			change: { operation: 'record_payment', ...plan.change },
			receipt: null,
		},
	}
}

async function preparePayments(
	tx: DbExecutor,
	context: ChatContext,
	source: ActionSource,
	request: PaymentsRequest,
	cited: Cited
): Promise<ProposeOutcome> {
	const balances = new Map<string, number | null>()
	const targets: PaymentTarget[] = []
	const changes: Omit<RecordPaymentChange, 'operation'>[] = []
	for (const [index, item] of request.payments.entries()) {
		const plan = await planPayment(tx, context, item, balances)
		if (plan.kind === 'refused') return { kind: 'refused', code: plan.code, index }
		if (await alreadyProposed(tx, context, source, plan.target, cited.replaces))
			return { kind: 'refused', code: 'already_proposed', index }
		targets.push(plan.target)
		changes.push(plan.change)
	}
	const target: PaymentsTarget = { operation: 'record_payments', payments: targets }
	await supersede(tx, context, source, 'record_payment', cited.replaces)
	await supersede(tx, context, source, 'record_payments', cited.replaces)
	const actionId = await insertAction(tx, {
		accountId: context.accountId,
		...source,
		kind: 'change',
		state: 'proposed',
		target,
		result: { kind: 'proposed' },
	})
	return {
		kind: 'proposed',
		block: {
			type: 'change_proposal',
			actionId,
			state: 'proposed',
			change: { operation: 'record_payments', payments: changes },
			receipt: null,
		},
	}
}

type Preview =
	{ kind: 'ok'; target: unknown; change: ChatChangeProposalBlock['change'] } | { kind: 'refused'; code: ChangeRefusal }

async function stage(
	tx: DbExecutor,
	context: ChatContext,
	source: ActionSource,
	preview: Preview,
	replaces: string | null = null
): Promise<ProposeOutcome> {
	if (preview.kind === 'refused') return refused(preview.code)
	const target = storedTarget.safeParse(preview.target)
	if (target.success) await supersede(tx, context, source, target.data.operation, replaces)
	const actionId = await insertAction(tx, {
		accountId: context.accountId,
		...source,
		kind: 'change',
		state: 'proposed',
		target: preview.target,
		result: { kind: 'proposed' },
	})
	return {
		kind: 'proposed',
		block: { type: 'change_proposal', actionId, state: 'proposed', change: preview.change, receipt: null },
	}
}

async function prepare(
	tx: DbExecutor,
	context: ChatContext,
	source: ActionSource,
	request: ChangeRequest,
	cited: Cited
): Promise<ProposeOutcome> {
	switch (request.operation) {
		case 'record_payment':
			return preparePayment(tx, context, source, request, cited)
		case 'record_payments':
			return preparePayments(tx, context, source, request, cited)
		case 'delete_payment':
		case 'remove_entry':
			return stage(tx, context, source, await previewDeletion(tx, context, request))
		case 'bulk_move': {
			const message = await teacherText(tx, context.accountId, source.messageId, cited.sourceMessage)
			if (message === null) return refused('source_not_found')
			return stage(tx, context, source, await proposeBulkMove(tx, context, message, request), cited.replaces)
		}
		default: {
			const message = await teacherText(tx, context.accountId, source.messageId, cited.sourceMessage)
			if (message === null) return refused('source_not_found')
			return stage(tx, context, source, await previewCardChange(tx, saidIn(message), request), cited.replaces)
		}
	}
}

export function proposeChange(
	db: Database,
	context: ChatContext,
	source: ActionSource,
	request: ChangeRequest,
	persist: (tx: DbExecutor, block: ChatChangeProposalBlock) => Promise<void>,
	cited: Cited = NO_CITE
): Promise<ProposeOutcome> {
	return db.transaction(async (tx) => {
		const outcome = await prepare(tx, context, source, request, cited)
		if (outcome.kind === 'proposed') await persist(tx, outcome.block)
		return outcome
	})
}

async function actionOf(executor: DbExecutor, accountId: string, actionId: string, lock = false) {
	const query = executor
		.select()
		.from(chatActions)
		.where(and(eq(chatActions.id, actionId), eq(chatActions.accountId, accountId)))
	const [row] = lock ? await query.for('update') : await query
	return row ?? null
}

type ProposalBlock = ChatChangeProposalBlock | ChatNoteChangeBlock | ChatReviewOfferBlock

const isProposal = (block: ChatBlock): block is ProposalBlock =>
	block.type === 'change_proposal' ||
	block.type === 'review_offer' ||
	(block.type === 'note_change' && block.mode === 'proposal')

async function proposalOf(executor: DbExecutor, accountId: string, action: ActionRow): Promise<ProposalBlock | null> {
	for (const reply of await repliesOf(executor, accountId, action.messageId)) {
		const block = blocksOf(reply).find((item) => isProposal(item) && item.actionId === action.id)
		if (block !== undefined && isProposal(block)) return block
	}
	return null
}

function proposalView(block: ProposalBlock, action: ActionRow): ProposalBlock {
	if (block.type === 'note_change') return noteChangeView(block, action)
	if (block.type === 'review_offer') return reviewOfferView(block, action)
	return changeView(block, action)
}

export async function presentChange(executor: DbExecutor, accountId: string, actionId: string): Promise<ChangeOutcome> {
	const action = await actionOf(executor, accountId, actionId)
	if (!action) return { kind: 'not_found' }
	if (action.kind !== 'change') return { kind: 'not_change' }
	const block = await proposalOf(executor, accountId, action)
	if (block === null) return { kind: 'not_found' }
	return { kind: 'ok', block: proposalView(block, action) }
}

async function settle(
	tx: DbExecutor,
	actionId: string,
	state: 'applied' | 'refused',
	result: { kind: 'applied' | 'declined' | 'stale' | 'failed'; issue?: ChatChangeIssue; index?: number },
	after?: unknown
) {
	await tx
		.update(chatActions)
		.set({ state, result, ...(after === undefined ? {} : { after }), updatedAt: sql`now()` })
		.where(eq(chatActions.id, actionId))
}

async function applyPayment(tx: DbExecutor, context: ChatContext, action: ActionRow, target: PaymentTarget) {
	const time = await lockTeacherTimeContext(tx, context.accountId, target.guard.timeZone, context.now)
	if (!time.ok) return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'time_zone_changed' })
	const [card] = await tx
		.select({ id: students.id, defaultLessonMinutes: students.defaultLessonMinutes, revision: students.revision })
		.from(students)
		.where(eq(students.id, target.studentId))
		.for('share')
	if (!card) return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'not_found' })
	if (card.revision !== target.guard.cardRevision)
		return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'student_changed' })
	const payment = await insertPayment(tx, card, {
		paidOn: target.paidOn,
		amountMinor: target.amountMinor,
		currency: target.currency,
		lessonsHundredths: target.lessonsHundredths,
		note: target.note,
	})
	await settle(tx, action.id, 'applied', { kind: 'applied' }, { paymentId: payment.id })
}

async function applyPayments(tx: DbExecutor, context: ChatContext, action: ActionRow, target: PaymentsTarget) {
	const zone = target.payments[0]!.guard.timeZone
	const time = await lockTeacherTimeContext(tx, context.accountId, zone, context.now)
	if (!time.ok) return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'time_zone_changed' })
	const cards = new Map<string, { id: string; defaultLessonMinutes: number; revision: number }>()
	for (const [index, payment] of target.payments.entries()) {
		const known = cards.get(payment.studentId)
		const [card] = known
			? [known]
			: await tx
					.select({ id: students.id, defaultLessonMinutes: students.defaultLessonMinutes, revision: students.revision })
					.from(students)
					.where(eq(students.id, payment.studentId))
					.for('share')
		if (!card) return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'not_found', index })
		if (card.revision !== payment.guard.cardRevision)
			return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'student_changed', index })
		cards.set(card.id, card)
	}
	const paymentIds: string[] = []
	for (const payment of target.payments) {
		const row = await insertPayment(tx, cards.get(payment.studentId)!, {
			paidOn: payment.paidOn,
			amountMinor: payment.amountMinor,
			currency: payment.currency,
			lessonsHundredths: payment.lessonsHundredths,
			note: payment.note,
		})
		paymentIds.push(row.id)
	}
	await settle(tx, action.id, 'applied', { kind: 'applied' }, { studentId: target.payments[0]!.studentId, paymentIds })
}

async function applyChange(tx: DbExecutor, context: ChatContext, action: ActionRow) {
	const parsed = storedTarget.safeParse(action.target)
	if (!parsed.success) {
		if (legacyTarget.safeParse(action.target).success)
			return settle(tx, action.id, 'refused', { kind: 'stale', issue: 'student_changed' })
		return settle(tx, action.id, 'refused', { kind: 'failed' })
	}
	const target = parsed.data
	if (target.operation === 'record_payment') return applyPayment(tx, context, action, target)
	if (target.operation === 'record_payments') return applyPayments(tx, context, action, target)
	if (target.operation === 'review_offer') return settle(tx, action.id, 'applied', { kind: 'applied' })
	const applied =
		target.operation === 'update_block' || target.operation === 'delete_block'
			? await applyNoteChange(tx, target)
			: target.operation === 'delete_payment' ||
				  target.operation === 'remove_note' ||
				  target.operation === 'remove_comment'
				? await applyDeletion(tx, context, target)
				: await applyCardChange(tx, context, target)
	if (applied.kind === 'applied') return settle(tx, action.id, 'applied', { kind: 'applied' }, applied.after)
	return settle(tx, action.id, 'refused', applied)
}

async function bulkAction(db: Database, accountId: string, actionId: string) {
	const action = await actionOf(db, accountId, actionId)
	if (!action || action.kind !== 'change' || !isBulkMove(action.target)) return null
	return (await proposalOf(db, accountId, action)) === null ? null : action
}

export async function checkChange(
	db: Database,
	commands: CalendarCommands | undefined,
	context: ChatContext,
	actionId: string
): Promise<ChangeOutcome> {
	if ((await bulkAction(db, context.accountId, actionId)) !== null) await checkBulk(db, commands, context, actionId)
	return presentChange(db, context.accountId, actionId)
}

export async function confirmChange(
	db: Database,
	context: ChatContext,
	actionId: string,
	commands?: CalendarCommands
): Promise<ChangeOutcome> {
	if ((await bulkAction(db, context.accountId, actionId)) !== null) {
		await confirmBulk(db, commands, context, actionId)
		return presentChange(db, context.accountId, actionId)
	}
	return db.transaction(async (tx) => {
		const action = await actionOf(tx, context.accountId, actionId, true)
		if (!action) return { kind: 'not_found' }
		if (action.kind !== 'change') return { kind: 'not_change' }
		if ((await proposalOf(tx, context.accountId, action)) === null) return { kind: 'not_found' }
		if (action.state === 'proposed') await applyChange(tx, context, action)
		return presentChange(tx, context.accountId, actionId)
	})
}

export function declineAction(db: Database, context: ChatContext, actionId: string): Promise<ChangeOutcome> {
	return db.transaction(async (tx) => {
		const action = await actionOf(tx, context.accountId, actionId, true)
		if (!action) return { kind: 'not_found' }
		if (action.kind === 'calendar') {
			const kept = await declineCalendarChange(tx, context.accountId, action)
			return kept.kind === 'ok' ? kept : { kind: 'not_found' }
		}
		if (action.kind !== 'change') return { kind: 'not_change' }
		if ((await proposalOf(tx, context.accountId, action)) === null) return { kind: 'not_found' }
		if (action.state === 'proposed') await settle(tx, action.id, 'refused', { kind: 'declined' })
		return presentChange(tx, context.accountId, actionId)
	})
}
