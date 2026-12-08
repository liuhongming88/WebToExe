    use super::*;

    #[test]
    fn html_gate_rejects_truncated_page() {
        // 真机残次品：DOCTYPE 后面只剩一句「开头、」
        assert!(!html_looks_complete("<html><body>开头、"));
        assert!(!html_looks_complete("<html>short</html>"));
        // 完整页面放行
        let ok = format!("<html><body>{}</body></html>", "x".repeat(1500));
        assert!(html_looks_complete(&ok));
    }

    #[test]
    fn truncated_html_is_not_accepted_as_code() {
        // extract_dev_code 抽到的半截 HTML 必须过不了门禁（宁可报错也不给孩子空白页）
        let half = "```html\n<html><body>开头、";
        assert!(extract_dev_code_fails_short(half));
    }

    fn extract_dev_code_fails_short(raw: &str) -> bool {
        match extract_dev_code(raw, "html") {
            Some(c) => !html_looks_complete(&c),
            None => true,
        }
    }
