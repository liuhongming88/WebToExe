//! 构建执行层：C++17 / Python / H5 套壳 APK / Windows Web 桌面应用流水线。

pub mod apk;
pub mod apk_sign;
pub mod cpp17;
pub mod python;
pub mod web_exe;

pub use cpp17::{BuildDone, Cpp17Builder};
pub use python::PythonBuilder;
pub use web_exe::WebExeBuilder;
