# [Feature / System / Task Name] Specification

## 1. Overview & Objective
Brief summary of the purpose, background, and expected outcome.

## 2. Technical Scope & Architecture
- Affected files, directories, components, or services.
- Data structures, interfaces, contracts, or schemas.
- External dependencies and constraints.

## 3. Parallel Execution Plan & Task Matrix
Group tasks into concurrent tracks. Independent tracks are dispatched to concurrent sub-agents simultaneously by the Lead Orchestrator.

### Track A: [e.g., Domain / Core / Engine]
- [ ] **Task A1**: [Description, target files, expected deliverable]
- [ ] **Task A2**: [Description, target files, expected deliverable]

### Track B: [e.g., UI / Subtitles / Presentation]
- [ ] **Task B1**: [Description, target files, expected deliverable]
- [ ] **Task B2**: [Description, target files, expected deliverable]

### Track C: [e.g., Assets / Audio / Pipeline Integration]
- [ ] **Task C1**: [Description, target files, expected deliverable]
- [ ] **Task C2**: [Description, target files, expected deliverable]

### Integration & Verification Gate (Sequential)
- [ ] **Task Final**: Merge results, holistic verification, build/test passes, and end-to-end QC.

## 4. Orchestration Directive
- **Sub-Agent Allocation**: The Lead Orchestrator allocates sub-agents dynamically across Track A, Track B, Track C, etc.
- **Verification Criteria**: Specific command, test suite, or output artifact validating each task.
- **Zero-Omission Mandate**: Every item above must be marked complete (`[x]`) with fresh verification evidence before the task is concluded.
