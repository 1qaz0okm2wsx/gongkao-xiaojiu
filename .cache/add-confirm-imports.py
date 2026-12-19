# -*- coding: utf-8 -*-
import io

pairs = {
    'src/renderer/src/components/content/ContentRepoPanel.tsx': (
        "import { ContentProgressBar } from '@renderer/components/content/ContentProgressBar';",
        "import { ContentProgressBar } from '@renderer/components/content/ContentProgressBar';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/CatalogPage.tsx': (
        "import type { AlignmentSuggestion } from '@main/ipc/contract';",
        "import type { AlignmentSuggestion } from '@main/ipc/contract';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/EssayPage.tsx': (
        "import { diffLines, diffStats } from '@renderer/lib/textDiff';",
        "import { diffLines, diffStats } from '@renderer/lib/textDiff';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/HistoryPage.tsx': (
        "import type { PracticeSessionSummary } from '@shared/types';",
        "import { confirmDialog } from '@renderer/components/common/confirm';\n"
        "import type { PracticeSessionSummary } from '@shared/types';",
    ),
    'src/renderer/src/routes/ImportWizard.tsx': (
        "import { X } from 'lucide-react';",
        "import { X } from 'lucide-react';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/NotesPage.tsx': (
        "import { MarkdownView } from '@renderer/components/common/MarkdownView';",
        "import { MarkdownView } from '@renderer/components/common/MarkdownView';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/QuestionBankPage.tsx': (
        "import { MarkdownView } from '@renderer/components/common/MarkdownView';",
        "import { MarkdownView } from '@renderer/components/common/MarkdownView';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/QuestionEditor.tsx': (
        "import { MarkdownView } from '@renderer/components/common/MarkdownView';",
        "import { MarkdownView } from '@renderer/components/common/MarkdownView';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/SettingsPage.tsx': (
        "import { ContentRepoPanel } from '@renderer/components/content/ContentRepoPanel';",
        "import { ContentRepoPanel } from '@renderer/components/content/ContentRepoPanel';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
    'src/renderer/src/routes/SourceLibraryPage.tsx': (
        "import { useSourceProgress } from '@renderer/lib/useSourceProgress';",
        "import { useSourceProgress } from '@renderer/lib/useSourceProgress';\n"
        "import { confirmDialog } from '@renderer/components/common/confirm';",
    ),
}

for path, (old, new) in pairs.items():
    text = io.open(path, encoding='utf-8').read()
    if "from '@renderer/components/common/confirm'" in text:
        print('skip import', path)
        continue
    if old not in text:
        print('MISS import', path)
        continue
    text = text.replace(old, new, 1)
    io.open(path, 'w', encoding='utf-8', newline='\n').write(text)
    print('import ok', path)