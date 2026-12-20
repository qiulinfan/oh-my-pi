import { describe, expect, test } from "bun:test";
import { compileTaxonomy } from "../scripts/compat-compiler/compile-taxonomy";

function taxonomySources(text: string) {
	return [
		{ file: "taxonomy/_collapse.kdl", text: 'collapse { thinking-suffix "-thinking" }' },
		{ file: "taxonomy/test.kdl", text },
	];
}

describe("compat taxonomy family selectors", () => {
	test("a family selector word may belong to one class only", () => {
		const compiled = compileTaxonomy(
			taxonomySources('class "one" { bounded "one"\nfamily "fast" glob="*fast*" selector=#true }'),
		);
		expect(compiled.classes[0]?.families[0]).toMatchObject({ id: "fast", selector: true });
		expect(() =>
			compileTaxonomy([
				...taxonomySources('class "one" { bounded "one"\nfamily "fast" glob="*fast*" selector=#true }'),
				{
					file: "taxonomy/other.kdl",
					text: 'class "two" { bounded "two"\nfamily "Fast" glob="*fast*" selector=#true }',
				},
			]),
		).toThrow(/family selector `Fast` is declared by both `one` and `two`/);
	});
});
