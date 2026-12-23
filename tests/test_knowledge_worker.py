"""The knowledge page's list, read and save (`finesub_knowledge.manage.handle`, the knowledge package's).

In this process, then through the desktop's door: `LocalProvider.knowledge`,
which starts the knowledge package's own process on the data directory's base.
"""

import hashlib
import json

import pytest
from pathlib import Path

from finesub_knowledge.manage import handle
from finesub.llm.knowledge.node.repo import KnowledgeRepo


@pytest.fixture
def knowledge(tmp_path, monkeypatch):
    # Where every launch context names it (WP-M2: the knowledge package's directory).
    root = tmp_path / "data" / "engines" / "finesub-knowledge" / "knowledge"
    monkeypatch.setenv("FINESUB_KNOWLEDGE_ROOT", str(root))
    repo = KnowledgeRepo.open(root)
    with repo.store.begin("user") as txn:
        subject = txn.create_node("test-subject", "subject", {"surface": "テスト", "intro": "原始简介", "category": "common"})
    yield subject.local_id, repo
    KnowledgeRepo.forget(root)


def test_read_edit_and_stale_save(knowledge):
    ident, repo = knowledge
    assert handle({"action": "list"})["entries"][0]["id"] == ident
    before = handle({"action": "read", "id": ident})
    saved = handle({"action": "save", "id": ident, "version": before["version"],
                    "content": before["content"].replace("原始简介", "更新简介")})
    assert "更新简介" in saved["content"]
    assert saved["rev"] > before["rev"]
    assert repo.store.revision(saved["rev"]).kind == "user"
    with pytest.raises(ValueError, match="已被其他任务修改"):
        handle({"action": "save", "id": ident, "version": before["version"], "content": before["content"]})
    assert "更新简介" in handle({"action": "read", "id": ident})["content"]


def test_invalid_edit_preserves_store(knowledge):
    ident, repo = knowledge
    before = handle({"action": "read", "id": ident})
    with pytest.raises(Exception):
        handle({"action": "save", "id": ident, "version": before["version"], "content": "invalid"})
    assert repo.rev == before["rev"]
    assert handle({"action": "read", "id": ident}) == before


def test_unrelated_entry_update_does_not_block_save(knowledge):
    ident, repo = knowledge
    before = handle({"action": "read", "id": ident})
    with repo.store.begin("user") as txn:
        txn.create_node("other-subject", "subject", {"surface": "別", "intro": "其他条目", "category": "common"})
    saved = handle({"action": "save", "id": ident, "version": before["version"],
                    "content": before["content"].replace("原始简介", "更新简介")})
    assert "更新简介" in saved["content"]


def test_provider_worker_roundtrip(knowledge, tmp_path, monkeypatch):
    from nonoka_x.local_provider import LocalProvider, ProviderError

    ident, _ = knowledge
    project = Path(__file__).resolve().parents[1]
    # The data directory's base, the one the knowledge package's context names.
    provider = LocalProvider(tmp_path / "data" / "tasks", project / "engines", issues=[])
    assert provider.knowledge({"action": "list"})["entries"][0]["id"] == ident
    before = provider.knowledge({"action": "read", "id": ident})
    saved = provider.knowledge({"action": "save", "id": ident, "version": before["version"],
                                "content": before["content"].replace("原始简介", "桌面编辑")})
    assert "桌面编辑" in saved["content"]
    with pytest.raises(ProviderError, match="已被其他任务修改"):
        provider.knowledge({"action": "save", "id": ident, "version": before["version"], "content": before["content"]})


# --- the report, a style's migrations, the game glossaries ----------------------------------------------------


OWN_LINE = "[语气词] 「うん」这类应答一律删掉，笑声留着。"


@pytest.fixture
def old_style(knowledge):
    """A style whose conventions say what the filler tier says now, written before there were tiers."""
    from finesub.llm.knowledge.node.proposals import apply_model_proposals
    from finesub.llm.knowledge.node.style_migrations import filler_tier

    _, repo = knowledge
    proposals = [{"op": "create_entry", "category": "style", "entry": "某组", "intro": "某组的口味", "reason": "t"},
                 {"op": "append_lines", "category": "style", "entry": "某组", "section": "约定", "content": OWN_LINE,
                  "reason": "t"}]
    text = "\n".join(json.dumps(p, ensure_ascii=False) for p in proposals)
    apply_model_proposals(f"<knowledge_proposals>\n{text}\n</knowledge_proposals>", repo=repo, task_id="t",
                          knowledge_read_rev=repo.rev, allow_categories=("style",))
    repo.store.conn.execute("DELETE FROM meta WHERE key=?", (filler_tier.PENDING_META_KEY,))
    filler_tier.record(repo)
    return repo.resolve_qualified("style/某组").subject_id


REPLY = "<filler_migration>" + json.dumps({"tier": "精简", "line": "[语气词] 笑声留着。", "remove_examples": [],
                                           "reason": "应答由档位管"}, ensure_ascii=False) + "</filler_migration>"


def test_a_style_moves_its_filler_line_to_the_tier_once_the_user_agrees(old_style):
    listed = next(e for e in handle({"action": "list"})["entries"] if e["id"] == old_style)
    assert listed["migrations"] == ["语气词改成档位"]
    asked = handle({"action": "migration_prompt", "id": old_style})
    assert OWN_LINE in asked["prompt"] and asked["title"] == "语气词改成档位"
    read = {"action": "migration_read", "id": old_style, "task": asked["task"], "rev": asked["rev"], "reply": REPLY}
    shown = handle(read)
    assert not shown["applied"] and any("[语气词] 精简" in line for line in shown["changes"])
    assert OWN_LINE in handle({"action": "read", "id": old_style})["content"]  # nothing written yet
    done = handle({**read, "apply": True})
    content = handle({"action": "read", "id": old_style})["content"]
    assert done["applied"] and "[语气词] 精简" in content and OWN_LINE not in content
    assert "migrations" not in next(e for e in handle({"action": "list"})["entries"] if e["id"] == old_style)
    with pytest.raises(ValueError, match="没有要迁移"):
        handle(read)


def test_a_migration_answer_for_another_state_or_one_that_does_not_read_writes_nothing(old_style):
    asked = handle({"action": "migration_prompt", "id": old_style})
    read = {"action": "migration_read", "id": old_style, "task": asked["task"], "rev": asked["rev"]}
    assert "回答" in handle({**read, "reply": "nothing useful"})["broken"]
    with pytest.raises(ValueError, match="用不了"):
        handle({**read, "reply": "nothing useful", "apply": True})
    with pytest.raises(ValueError, match="改动过"):
        handle({**read, "rev": asked["rev"] - 1, "reply": REPLY, "apply": True})
    assert OWN_LINE in handle({"action": "read", "id": old_style})["content"]


def test_the_report_reads_and_writes_nothing(knowledge):
    ident, repo = knowledge
    before = repo.rev
    lines = handle({"action": "report"})["lines"]
    assert lines[0].startswith("knowledge signals report") and repo.rev == before
    assert "no subject named" in handle({"action": "report", "subject": "無い"})["lines"][0]


def glossary_file(tmp_path):
    data = json.dumps({"format": 2, "built": "2026-11-13", "game": {"name": "原神", "aliases": ["Genshin"], "intro": "i"},
                       "terms": [{"ja": "ナヒーダ", "zh": "纳西妲"}]}, ensure_ascii=False).encode()
    path = tmp_path / "g.json"
    path.write_bytes(data)
    return path, hashlib.sha256(data).hexdigest()


def test_a_published_glossary_is_installed_and_another_file_is_not(knowledge, tmp_path, monkeypatch):
    from finesub.llm import glossary_store

    path, sha = glossary_file(tmp_path)
    offered = {item["game"]: item for item in handle({"action": "glossaries"})["glossaries"]}
    assert set(offered) == {"原神", "崩坏：星穹铁道", "绝区零"} and not any(item["installed"] for item in offered.values())
    with pytest.raises(ValueError, match="不在清单里"):
        handle({"action": "glossary_install", "path": str(path)})
    monkeypatch.setattr(glossary_store, "published", lambda manifest=None: [
        glossary_store.Published("原神", (), "https://example.test/g.json", path.stat().st_size, sha)])
    (item,) = handle({"action": "glossary_install", "path": str(path)})["glossaries"]
    assert item["installed"] and item["current"]


def test_the_page_reaches_a_download_and_a_model_only_through_the_core(monkeypatch, tmp_path):
    from nonoka_x.local_provider import LocalProvider, ProviderError
    from nonoka_x.runtime import fetch

    provider = LocalProvider(tmp_path / "tasks", Path(__file__).resolve().parents[1] / "engines", issues=[])
    asked = []

    def package(request):
        asked.append(request)
        return {"glossaries": {"glossaries": [{"game": "原神", "url": "https://example.test/g.json", "size": 3, "sha256": "a" * 64}]},
                "glossary_install": {"glossaries": []},
                "migration_prompt": {"prompt": "p", "task": "t", "rev": 7},
                "migration_read": {"changes": ["改"], "applied": False}}[request["action"]]

    monkeypatch.setattr(provider, "_knowledge", package)
    monkeypatch.setattr(fetch, "download_file", lambda asset, path: path.write_bytes(b"abc"))
    monkeypatch.setattr(provider, "llm_complete", lambda request: {"content": "reply to " + request["messages"][0]["content"]})
    assert provider.knowledge({"action": "glossary_fetch", "game": "原神"}) == {"glossaries": []}
    assert asked[-1]["action"] == "glossary_install"
    assert provider.knowledge({"action": "migrate_style", "id": "x"}) == {"changes": ["改"], "applied": False, "reply": "reply to p"}
    assert asked[-1] == {"action": "migration_read", "id": "x", "task": "t", "rev": 7, "reply": "reply to p"}
    with pytest.raises(ProviderError):
        provider.knowledge({"action": "glossary_install", "path": "/etc/passwd"})
    with pytest.raises(ProviderError):
        provider.knowledge({"action": "glossary_fetch", "game": "無い"})
