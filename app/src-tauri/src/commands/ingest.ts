import { State } from '../state';
import { Project } from '../utils/project';

export async function ingestProject(state: State<Project>): Promise<void> {
    if (state.sourceCode && !state.sourceCode.trim().isEmpty()) {
        return;
    }

    const fileDialog = new FileDialogBuilder();
    fileDialog.addFilter('Source Code', ['rs', 'js', 'ts', 'py', 'go', 'java', 'cpp', 'c']);
    const path = fileDialog.showOpenSingleFile();

    if (path && path.exists()) {
        const sourceCode = await Deno.readTextFile(path);
        state.sourceCode = sourceCode;
        return;
    }

    throw new Error('No source code found');
}
