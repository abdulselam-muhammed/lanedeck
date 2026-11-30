<!-- lanedeck protocol: 1 -->
# Set up the project for lanedeck

The AI has to prepare three files so the dashboard can follow this project:
- `.lanedeck/project.md`: what the project is, its stack, default branch, and how to run and test it.
- `.lanedeck/map.md`: the project's work map, drawn as stages and steps with their states.
- `.lanedeck/glossary.md`: terms that only make sense in this project.

From now on the AI also follows two rules, which are written into `.lanedeck/PROTOCOL.md`:
- Every question it asks comes with its options and a suggested answer, so you can accept it in one click.
- It keeps the work map current itself (subagents report `Map changes:`, the parent session applies them as each subagent finishes); you never have to correct the map.

## Steps
- [ ] Copy the prompt below and send it to your AI.
- [ ] The AI writes project.md, map.md and glossary.md.

There is nothing for you to review or tick: once the AI has written the files, this file archives itself. It stays in the inbox while a question in it is unanswered.

## Prompt for the Claude Code plugin
```
/lanedeck:init
```

## Prompt for any AI
````
{{PROMPT}}
````
