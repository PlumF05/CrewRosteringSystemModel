"""Regression checks for the optional documentation generator; stdlib only."""
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest


class LearningBundleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="crsm-learning-tests-")
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name) / "project"
        self.script = self.root / "scripts" / "build-learning-html.py"
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(pathlib.Path(__file__).with_name("build-learning-html.py"), self.script)
        sources = {
            "docs/README.md": "# 文档导航\n现行资料导航",
            "docs/PROJECT-GUIDE.md": "# 项目指导书\n[术语](GLOSSARY.md)",
            "docs/LEARNING-GUIDE.md": "# 学习路线\n仓库学习路线唯一标记",
            "docs/GLOSSARY.md": "# 术语\n词汇表",
            "docs/implementation/ACCEPTANCE.md": "# 验收\npending",
            "docs/implementation/VERIFICATION.md": "# 验证\n[检查](../reviews/example.md)",
            "docs/reviews/example.md": "# 检查证据",
            "docs/troubleshooting.md": "# 排障",
            "docs/adr/ADR-001.md": "# 存储选型",
            "docs/adr/ADR-002.md": "# 框架选型",
            "docs/adr/0001-retain-frontend-desktop.md": "# 保留纯前端",
        }
        for relative, text in sources.items():
            file = self.root / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text, encoding="utf-8")

    def run_generator(self, *args, cwd=None):
        return subprocess.run(
            [sys.executable, str(self.script), *args],
            cwd=cwd or self.root, capture_output=True, text=True, encoding="utf-8",
            timeout=15,
        )

    def test_uses_repository_learning_sources(self):
        result = self.run_generator()
        self.assertEqual(result.returncode, 0, result.stderr)
        output = (self.root / "docs/learning-bundle.html").read_text(encoding="utf-8")
        self.assertTrue("仓库学习路线唯一标记" in output, "repository learning guide was omitted")
        self.assertNotIn("源文件缺失", output)
        self.assertNotIn("304 项测试全绿", output)

    def test_rebases_nested_document_links(self):
        result = self.run_generator()
        self.assertEqual(result.returncode, 0, result.stderr)
        output = (self.root / "docs/learning-bundle.html").read_text(encoding="utf-8")
        self.assertTrue('href="reviews/example.md"' in output, "nested document link was not rebased")
        self.assertIn('href="GLOSSARY.md"', output)

    def test_runs_from_other_directory_with_explicit_output(self):
        output = pathlib.Path(self.temp.name) / "export" / "bundle.html"
        result = self.run_generator("--output", str(output), cwd=self.temp.name)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(output.is_file())
        text = output.read_text(encoding="utf-8")
        self.assertIn('href="../project/docs/reviews/example.md"', text)
        self.assertFalse((self.root / "docs/learning-bundle.html").exists())

    def test_missing_required_source_fails_without_writing_bundle(self):
        (self.root / "docs/PROJECT-GUIDE.md").unlink()
        result = self.run_generator()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("PROJECT-GUIDE.md", result.stderr)
        self.assertFalse((self.root / "docs/learning-bundle.html").exists())


if __name__ == "__main__":
    unittest.main()
