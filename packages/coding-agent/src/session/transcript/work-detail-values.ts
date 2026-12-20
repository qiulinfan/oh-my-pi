/** Work-detail mode names. Import-free: the CLI argv bootstrap reads them before pi-utils loads. */
export const WORK_DETAILS = ["compact", "standard", "verbose"] as const;
export type WorkDetail = (typeof WORK_DETAILS)[number];

export function isWorkDetail(value: unknown): value is WorkDetail {
	return (WORK_DETAILS as readonly unknown[]).includes(value);
}
