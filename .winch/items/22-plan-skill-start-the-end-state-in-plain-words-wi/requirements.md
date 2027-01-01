# Plan skill: start the end state in plain words, with what changes for the people who use the product

- Item: 22
- Description revision: sha256:3ae2ae02e2f899645c1f9817752561704b0ece0c7ddb7c9c55828e4b559efd3a

## Criteria

- C1: The template in `skills/winch-plan/SKILL.md` has the two lines of decision 1 under `## End state`, with a blank line between them.
- C2: The list of rules below the template starts with the entry of decision 2, word for word.
- C3: CHANGELOG.md has this line under `[Unreleased]`: `- The plan skill asks for an end state that starts in plain words, with what changes for the people who use the product. The end state opens the pull request body.`
- C4: `npm run check:phase` passes, and no existing test is changed.

## Resources

- R1: skills/winch-plan/SKILL.md (read 2027-01-01)
- R2: src/pull-request.ts (read 2027-01-01)
- R3: src (read 2027-01-01)
- R4: test (read 2027-01-01)
- R5: scripts (read 2027-01-01)
- R6: package.json (read 2027-01-01)
- R7: .github (read 2027-01-01)
- R8: templates (read 2027-01-01)
- R9: .winch (read 2027-01-01)
- R10: .winch/items (read 2027-01-01)

## Description

> ### What
> `## End state` of a plan opens the body of the item's pull request, so it is the first thing a person reads there. The plan skill asks only for "what is true when the item is done, in a few sentences" (`skills/winch-plan/SKILL.md`), and the agent answers in names of functions, files and options. The plans of #16 and #18 are examples: a person who does not know the code cannot tell from their first lines what the change is for.
>
> The skill now asks for two paragraphs: first what changes for the people who use the product, in plain words; then the technical end state, as complete as it is today.
>
> Decisions already made; there is nothing to ask a person:
> 1. In the template of `plan.md`, the one placeholder line under `## End state` becomes these two, with a blank line between them:
>    - `<one or two sentences in plain words: what changes for the people who use the product, or that nothing changes for them>`
>    - `<what is true when the item is done, in a few sentences>`
> 2. The list of rules below the template gets this entry as its first one (the line breaks may differ, the words may not):
>
>    > `## End state` opens the body of the item's pull request, where a person who may not know the code reads it first. Its first paragraph, one line of one or two sentences, says in plain words what changes for the people who use the product. It names no function, file or test; a command, an option or a text those people type or see may stand there. When nothing changes for them (a refactoring, tests, internal documentation), say exactly that and invent no benefit. The technical end state follows in a paragraph of its own, as complete as it would be without the first.
>
> 3. `winch` does not check the wording: what it asks of `## End state` stays "there once, not empty" (docs/architecture.md).
> 4. No test holds the new text. Whether an instruction works is a question for a model, not for the stand-in (docs/testing.md, "Skill trials"). A person runs that trial on the pull request before the merge. It is not part of this item: the plan holds no condition about it and no phase runs it.
> 5. The pull request of this item does not show the effect: the plan and the body are written by the released version this repository runs.
> ### Human decisions
> None.
> ### Done when
> - The template in `skills/winch-plan/SKILL.md` has the two lines of decision 1 under `## End state`, with a blank line between them.
> - The list of rules below the template starts with the entry of decision 2, word for word.
> - CHANGELOG.md has this line under `[Unreleased]`: `- The plan skill asks for an end state that starts in plain words, with what changes for the people who use the product. The end state opens the pull request body.`
> - `npm run check:phase` passes, and no existing test is changed.
> ### Spec / context reference
> `skills/winch-plan/SKILL.md`, "plan.md": the template and the list of rules below it. `src/pull-request.ts`, `parts()`: each line of `## End state` becomes one entry of the body's first section, which is why the first paragraph is one line. docs/architecture.md, "The body, in this order". docs/testing.md, "Skill trials".
> ### Out of scope
> Every other instruction of the plan skill; the other skills, the plan review included; `src/`, `test/` and `scripts/`; the order and the rendering of the pull request body; the trial of the skill with a model; plans and pull requests that already exist; `package.json`, `.github/`, `templates/`, `.winch/` (except the item folder that winch itself writes under `.winch/items/`).
