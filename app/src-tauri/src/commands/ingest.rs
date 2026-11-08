use std::path::PathBuf;
use tauri::api::dialog::FileDialogBuilder;
use tauri::State;
use crate::utils::project::Project;

#[tauri::command]
fn ingest_project(state: State<'_, Project>) -> Result<(), String> {
    if let Some(source_code) = &state.source_code {
        if !source_code.is_empty() {
            return Ok(());
        }
    }

    let mut file_dialog = FileDialogBuilder::new();
    file_dialog.add_filter("Source Code", &["rs", "js", "ts", "py", "go", "java", "cpp", "c"]);
    let path = file_dialog.show_open_single_file().unwrap_or_default();

    if let Some(path) = path {
        if path.exists() {
            let source_code = std::fs::read_to_string(&path).map_err(|_| "Failed to read source code".to_string())?;
            state.source_code = Some(source_code);
            return Ok(());
        }
    }

    Err("No source code found".to_string())
}
