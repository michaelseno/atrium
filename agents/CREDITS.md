# Credits for the role prompts

The role prompts in this directory are original text written for Atrium's unattended pipeline. They draw on the sources below. Atrium is licensed under GPL-3.0; the MIT notice below covers the adapted agency-agents material.

## Adapted from the owner's own agent definitions

These roles condense the responsibilities, quality bars, and review checklists of the project owner's personal Claude Code agents. They were rewritten for unattended use: no dispatching of other agents, no human gates, no git or GitHub operations, and Atrium's result contract in place of free-form reports.

| Role | Based on |
|---|---|
| po | owner's `po` agent |
| architect | owner's `architect` agent (plus Atrium's subtask split and reviewer tagging) |
| uiux | owner's `uiux` agent |
| dev-backend | owner's `dev-backend` agent |
| dev-frontend | owner's `dev-frontend` agent |
| security-reviewer | owner's `security-reviewer` agent |
| qa | owner's `qa` agent |
| quality-reviewer | owner's `quality-reviewer` agent |
| release-manager | owner's `release-manager` agent (reduced to writing PR text) |
| coordinator | new; the release summary follows the owner's Release Readiness Summary |

## Adapted from agency-agents (MIT)

`design-reviewer` adapts and condenses ideas from two files in agency-agents, https://github.com/msitarzewski/agency-agents :

- `design/design-ui-finish-gate-reviewer.md`: the finish-gate decision (pass or hold), evidence before opinion, protecting product specificity, and the review order (product legibility, hierarchy, states, responsive behaviour, implementation fidelity).
- `design/design-ux-architect.md`: consistency with the design foundations (tokens, spacing and type scales, component architecture, responsive strategy, accessibility).

Persona text, emoji, external catalogue references, and example code were removed.

```
MIT License

Copyright (c) 2025 AgentLand Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
