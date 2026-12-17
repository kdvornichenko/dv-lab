'use client'

import { useId, useState } from 'react'

import { ChevronDown, ChevronUp } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import { TOUCH } from './change-proposal'

export const BATCH_VISIBLE = 3

export function useBatchList<T>(items: readonly T[]) {
	const [open, setOpen] = useState(false)
	const listId = useId()
	const many = items.length > BATCH_VISIBLE
	const shown = many && !open ? items.slice(0, BATCH_VISIBLE) : items
	return { open, many, shown, listId, toggle: () => setOpen((value) => !value) }
}

export function ShowAll({
	list,
	more,
	fewer,
}: {
	list: { open: boolean; many: boolean; listId: string; toggle: () => void }
	more: string
	fewer: string
}) {
	if (!list.many) return null
	return (
		<div className="pl-6">
			<Button
				variant="secondary"
				size="compact"
				className={cn('text-caption text-muted-foreground', TOUCH)}
				trailingIcon={list.open ? ChevronUp : ChevronDown}
				aria-expanded={list.open}
				aria-controls={list.listId}
				onClick={list.toggle}
			>
				{list.open ? fewer : more}
			</Button>
		</div>
	)
}
