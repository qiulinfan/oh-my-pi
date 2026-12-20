/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The work-detail selector: how much of its thinking and tool work the session shows
 * (compact, standard, verbose). The composer's work-detail chip opens it.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { WORK_DETAIL_INFO, WORK_DETAILS, type WorkDetail } from "../../../session/transcript/work-detail";
import { SelectSheet } from "./select-sheet";

export interface WorkDetailSelectorProps {
	readonly current: WorkDetail;
	onSelect(mode: WorkDetail): void;
	onCancel(): void;
}

export function WorkDetailSelector(props: WorkDetailSelectorProps): JSXNode {
	const items: TspPickerItem[] = WORK_DETAILS.map(mode => ({
		id: mode,
		label: WORK_DETAIL_INFO[mode].label,
		detail: WORK_DETAIL_INFO[mode].detail,
	}));
	return (
		<SelectSheet
			title="Work details"
			subtitle="How much of its thinking and tool work this session shows"
			icon="sliders"
			noun="modes"
			items={items}
			current={[props.current]}
			term={{ title: "Work Details", hint: null }}
			onPick={id => props.onSelect(id as WorkDetail)}
			onCancel={props.onCancel}
		/>
	);
}
