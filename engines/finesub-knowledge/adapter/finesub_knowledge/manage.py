"""The knowledge package's own operations, run inside a knowledge process.

The knowledge page's own (`handle`): the entries' list, read and save (moved
from the core's `nonoka_x.knowledge_worker.handle`, WP-K), the read-only report,
a style's one-time migrations and the game glossaries -- FineSub's `knowledge
report`, `migrate-style` and `glossary` commands, less what they fetch or ask a
model themselves: the core downloads and calls the model. And the subject
preparation a task does before it starts (`prepare_subjects`, formerly the
store half of `nonoka_x.worker.prepare_knowledge_subjects`). All open the
store with FineSub's own code, which is why they run here and nowhere else.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Mapping, Sequence

#: The subject kinds the desktop offers, as the core's prompt context names
#: them (`nonoka_x.worker._KIND_LABELS`, which the correction half keeps).
KIND_LABELS = {
    "streamer": "主播 / 频道",
    "work": "作品 / 节目",
    "topic": "其他知识主题",
}


# --- the knowledge page --------------------------------------------------------------


def handle(request: dict) -> dict:
    from finesub.llm.knowledge.base import knowledge_root_path, knowledge_write_lock
    from finesub.llm.knowledge.node.edit import edit_subject
    from finesub.llm.knowledge.node.repo import KnowledgeRepo

    root = knowledge_root_path()
    repo = KnowledgeRepo.open(root)

    def entry(subject, rev):
        content = repo.entry_text(subject.local_id, rev)
        return {"id": subject.local_id, "name": subject.payload["surface"],
                "category": subject.payload["category"], "content": content,
                "version": hashlib.sha256(content.encode()).hexdigest(), "rev": rev}

    action = request.get("action")
    if action == "list":
        from finesub.llm.knowledge.node.style_migrations import waiting

        rev = repo.rev
        entries = []
        for s in repo.subjects(rev=rev):
            item = {"id": s.local_id, "name": s.payload["surface"],
                    "category": s.payload["category"], "intro": s.payload.get("intro", "")}
            if item["category"] == "style" and (left := waiting(repo, s.local_id)):
                item["migrations"] = [migration.title for migration in left]
            entries.append(item)
        return {"entries": entries, "rev": rev}
    if action == "report":
        from finesub.llm.knowledge.report import build_report

        name = str(request.get("subject") or "").strip()
        return {"lines": build_report(repo.store, subject=name or None)}
    if action == "glossaries":
        return glossaries(root)
    if action == "glossary_install":
        return install_glossary(root, str(request.get("path") or ""))
    if action not in ("read", "save", "migration_prompt", "migration_read"):
        raise ValueError("未知知识库操作")
    ident = request.get("id")
    if not isinstance(ident, str):
        raise ValueError("请选择知识库条目")
    if action == "read":
        rev = repo.rev
        subject = next((s for s in repo.subjects(rev=rev) if s.local_id == ident), None)
        if subject is None:
            raise ValueError("条目已不存在，请刷新列表")
        return entry(subject, rev)
    if action == "migration_prompt":
        return migration_prompt(repo, ident)
    if action == "migration_read":
        with knowledge_write_lock(root) as acquired:
            if not acquired:
                raise ValueError("知识库正忙，请稍后重试")
            return migration_read(repo, ident, request)
    content = request.get("content")
    if not isinstance(content, str) or not content.strip() or len(content.encode()) > 1_000_000:
        raise ValueError("条目内容不能为空，且不能超过 1 MB")
    with knowledge_write_lock(root) as acquired:
        if not acquired:
            raise ValueError("知识库正忙，请稍后重试")
        subject = next((s for s in repo.subjects() if s.local_id == ident), None)
        if subject is None:
            raise ValueError("条目已不存在，请刷新列表；当前编辑已保留")
        current = entry(subject, repo.rev)
        if request.get("version") != current["version"]:
            raise ValueError("条目已被其他任务修改，未保存。请复制当前编辑后重新加载条目")
        report = edit_subject(repo, subject, content, note="Nonoka X 知识库编辑")
        result = entry(repo.store.node(ident), repo.rev)
        result["warnings"] = report.rejected
        return result


# --- a style's one-time migrations ----------------------------------------------------


def _next_migration(repo: Any, subject_id: str) -> Any:
    from finesub.llm.knowledge.node.style_migrations import waiting

    if repo.store.node(subject_id) is None:
        raise ValueError("条目已不存在，请刷新列表")
    left = waiting(repo, subject_id)
    if not left:
        raise ValueError("这套风格没有要迁移的内容了，请刷新列表")
    return left[0]


def migration_prompt(repo: Any, subject_id: str) -> dict[str, Any]:
    """What the style's next migration asks a model. `rev` pins what it was asked about."""

    from finesub.llm.knowledge.node.render import HandleMap

    migration = _next_migration(repo, subject_id)
    rev = repo.rev
    return {"task": migration.task_id, "title": migration.title, "rev": rev,
            "prompt": migration.render(repo, subject_id, HandleMap())}


def migration_read(repo: Any, subject_id: str, request: Mapping[str, Any]) -> dict[str, Any]:
    """The model's reply read, and with `apply` written: FineSub's `run_migration` after its call.

    Preview and write read the same reply against the same revision, so what is
    written is what was shown; a knowledge base changed in between is refused.
    """

    from finesub.llm.knowledge.node.proposals import apply_proposals
    from finesub.llm.knowledge.node.render import HandleMap
    from finesub.llm.knowledge.node.style_migrations import core

    migration = _next_migration(repo, subject_id)
    if (request.get("task"), request.get("rev")) != (migration.task_id, repo.rev):
        raise ValueError("知识库在这期间改动过，请重新生成修改建议")
    handles = HandleMap()
    migration.render(repo, subject_id, handles)  # the handles the reply names its lines by
    answer = migration.read(str(request.get("reply") or ""), repo, subject_id, handles)
    out: dict[str, Any] = {"task": migration.task_id, "title": migration.title, "rev": repo.rev, "applied": False,
                           "refused": list(answer.refused), "notes": list(answer.notes), "broken": answer.broken}
    if not request.get("apply"):
        return {**out, "changes": core._proposed_changes(repo, handles, answer.proposals)}
    if answer.broken:
        raise ValueError(f"模型的回答用不了：{answer.broken}")
    before = core._lines(repo, subject_id)
    report = apply_proposals(answer.proposals, repo=repo, allow_categories=(core.STYLE,), task_id=migration.task_id,
                             knowledge_read_rev=repo.rev, handles=handles)
    if report.rolled_back:
        raise ValueError("修改没有通过检查，已整批撤回")
    if not answer.refused:
        core.clear_pending(repo.store, migration.pending_key, subject_id)
    return {**out, "applied": True, "rev": repo.rev,
            "changes": core._landed_changes(before, core._lines(repo, subject_id))}


# --- game glossaries --------------------------------------------------------------------


def glossaries(root: Any) -> dict[str, Any]:
    """The published game glossaries, each with where to fetch it and whether that build is the one installed."""

    from finesub.llm import glossary_store

    installed = glossary_store.installed(root)
    offered = [
        {"game": e.game, "url": e.url, "size": e.size, "sha256": e.sha256,
         "installed": e.game in installed,
         "current": e.game in installed and installed[e.game].sha256 == e.sha256}
        for e in glossary_store.published()
    ]
    names = {item["game"] for item in offered}
    return {"glossaries": [*offered, *(
        {"game": game, "url": "", "size": 0, "sha256": entry.sha256, "installed": True, "current": True}
        for game, entry in installed.items() if game not in names)]}


def install_glossary(root: Any, path: str) -> dict[str, Any]:
    """Install a downloaded glossary; its bytes have to be one the manifest lists."""

    from finesub.llm import glossary_store

    with open(path, "rb") as handle:
        data = handle.read()
    if hashlib.sha256(data).hexdigest() not in {e.sha256 for e in glossary_store.published()}:
        raise ValueError("这份专名列表不在清单里")
    glossary_store.install(root, data)
    return glossaries(root)


# --- subjects before a task --------------------------------------------------------------


def _split_aliases(value: Any, subject: str) -> list[str]:
    aliases: list[str] = []
    for alias in re.split(r"[、,，;；\n]+", str(value or "")):
        alias = alias.strip()
        if alias and alias != subject and alias not in aliases:
            aliases.append(alias)
    return aliases


def _create_knowledge_subject(repo: Any, item: Mapping[str, Any], task_id: str) -> Any:
    """Create one user-described subject; returns its resolved entry.

    The subject fields are explicit user input, not a guess extracted from a
    transcript. Persisting that small scaffold makes an empty repository
    usable immediately; the model-owned update still decides which video
    facts are reliable enough to append.
    """

    from finesub.llm.knowledge.node.proposals import apply_model_proposals

    subject = str(item.get("subject") or "").strip()
    kind = str(item.get("kind") or "streamer")
    category = "streamer" if kind == "streamer" else "common"
    kind_label = KIND_LABELS.get(kind, KIND_LABELS["topic"])
    description = " ".join(str(item.get("description") or "").split())
    intro = (description or f"用户在字幕任务中指定的{kind_label}知识主体。")[:240]
    proposal = {
        "op": "create_entry",
        "category": category,
        "entry": subject,
        "intro": intro,
        "entry_type": "其他" if category == "common" else "",
        "aliases": _split_aliases(item.get("aliases"), subject),
        "reason": "用户在任务设置中明确指定此主体；初始化词条以承接本次及后续任务知识。",
    }
    proposal_text = (
        "<knowledge_proposals>\n"
        + json.dumps(proposal, ensure_ascii=False, separators=(",", ":"))
        + "\n</knowledge_proposals>"
    )
    report = apply_model_proposals(
        proposal_text,
        repo=repo,
        task_id=f"{task_id}:subject-bootstrap",
        knowledge_read_rev=repo.rev,
    )
    # A concurrent task may have created it after our first resolve; either
    # way the entry must exist now.
    resolved = repo.resolve(subject)
    if resolved is None:
        reasons = "; ".join(record.reason for record in report.skipped) or "unknown reason"
        raise RuntimeError(f"知识主体「{subject}」初始化失败：{reasons}")
    return resolved


def prepare_subjects(
    subjects: Sequence[Mapping[str, Any]], *, knowledge: str | None, task_id: str,
    knowledge_root: Any = None,
) -> dict[str, Any]:
    """Resolve the picked subjects to engine names, creating new ones first.

    Existing subjects travel by store id, which survives a rename; the engine
    is handed `category/key`, the qualified form its human lookup accepts
    without ambiguity. A subject without an id is created here -- the provider
    only lets that through under `update` -- unless an entry of that name
    already exists, which is then reused rather than duplicated.
    """

    from finesub.llm.knowledge.base import knowledge_root_path
    from finesub.llm.knowledge.node.repo import KnowledgeRepo

    repo = KnowledgeRepo.open(knowledge_root_path(knowledge_root))
    names: list[str] = []
    created: list[str] = []
    for item in subjects:
        subject = str(item.get("subject") or "").strip()
        ident = str(item.get("id") or "").strip()
        if ident:
            node = next((s for s in repo.subjects() if s.local_id == ident), None)
            if node is None:
                raise RuntimeError(f"知识主体「{subject}」已不在知识库中，请重新选择")
            category, key = str(node.payload["category"]), str(node.payload["surface"])
        else:
            resolved = repo.resolve(subject)
            if resolved is None:
                if knowledge != "update":
                    raise RuntimeError(f"知识库里没有「{subject}」，只有自动更新模式可以新建主体")
                resolved = _create_knowledge_subject(repo, item, task_id)
                created.append(resolved.key)
            category, key = resolved.category, resolved.key
        name = f"{category}/{key}"
        if name not in names:
            names.append(name)
    return {"names": names, "created": created, "rev": repo.rev}


def describe() -> dict[str, Any]:
    """What this knowledge package is, for a readiness check that asks."""

    from .protocol import PROTOCOL_VERSION

    return {"package": "finesub-knowledge", "protocol": PROTOCOL_VERSION}
