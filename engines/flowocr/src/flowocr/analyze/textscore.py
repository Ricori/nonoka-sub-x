"""事件"不是字"的概率：屏上那个框里其实没有文字（图标、花纹、纹理被读成了字）的可能性，写进事件的 `junk`。

为什么（noise-score 计划，owner 2026-12-04："用更复杂的打分机制，比如说文本看起来有没有信息量"）：原来的噪音判据各管一处、口径不同——
区域标签 `noise`（区域里 run 又少又短，整个区域一刀切）、非主轨分组的 `noise` 组（置信度 < 0.7、没有内容字）。
在 22 段素材 777 个看图标注的事件上，三条并起来抓"不是字"的精确率 0.55、召回率 0.76，真字被判成噪音 171 条；
`noise` 区域里一半以上是真字（hikaru 的 `あのさ` 置信度 1.0、17 帧）。

判法：每个事件一组手写特征（`features`：置信度、帧数、时长、字的构成、字宽比、字高、在片中出现几次、所在区域……），
一个小的梯度提升树（`MODEL_PATH`，100 棵深度 3 的树，存成 JSON 跟着代码走）给出概率。**运行时只用 numpy**（`TreeModel`）；
训练要 sklearn（`python -m flowocr.analyze.textscore <标注>... --save`，标注在 `data/gt/`，不进版本库）。

**什么时候要重训**：上游改了事件的切分、标或这里的特征，分数就和训练时的口径对不上——按 `gt_rows` 从新产物重算特征、重跑留一视频、再 `--save`。
训练素材以四款画面布局相近的游戏直播为主（另有字幕、新闻、幻灯片等九段），模型用了框的位置（`cx` / `cy`），
竖屏、字幕在上方这类新布局上分数会偏。真值里没有内容字、屏上又真有字的事件只有 23 个，留一视频时其中 10 个被判成不是字——屏上真有的 `……` 约四成会进 `noise` 组。

这里只打分、不删也不改任何东西；用不用、门槛多少由消费方定（非主轨分组 `offmain`、匹配器的喂法 `scriptmatch`）。
"""
from __future__ import annotations

import json
import math
import re
import statistics
import unicodedata
from collections import Counter
from pathlib import Path

import numpy as np

from flowocr.artifacts import evalkit

MODEL_PATH = Path(__file__).resolve().parent / "models" / "text_junk.json"
"""随代码走的模型（`data/` 不进版本库；树的结点就几百个数，存成 JSON）。"""

SCHEMA = "flowocr-textjunk-gbdt/1"

KANA = re.compile(r"[぀-ヿ]")
HAN = re.compile(r"[㐀-鿿]")
LATIN = re.compile(r"[A-Za-zＡ-Ｚａ-ｚ]")
DIGIT = re.compile(r"[0-9０-９]")
HANGUL = re.compile(r"[가-힯]")


def char_units(t: str) -> float:
    """字宽单位：全角字 1、半角字 0.55（字宽比的分母）。"""
    u = sum(1.0 if unicodedata.east_asian_width(c) in "WF" else 0.55 for c in "".join(t.split()))
    return max(u, 0.5)


def text_features(t: str) -> dict[str, float]:
    """只看读数本身的特征：长度、各字类占比、字类混杂、大小写乱跳、重复字。"""
    s = "".join(t.split())
    n = max(1, len(s))
    clen = evalkit.content_len(t)
    cls = {"kana": len(KANA.findall(s)), "han": len(HAN.findall(s)), "latin": len(LATIN.findall(s)),
           "digit": len(DIGIT.findall(s)), "hangul": len(HANGUL.findall(s))}
    lat = [c for c in s if LATIN.match(c)]
    cc = Counter(s)
    short = float(clen <= 2)
    return {
        "len": float(len(s)), "clen": float(clen), "punct_frac": 1 - clen / n,
        **{f"{k}_frac": v / n for k, v in cls.items()},
        "other_frac": max(0, n - sum(cls.values())) / n,
        "n_scripts": float(sum(1 for v in cls.values() if v)),
        # 大小写乱跳（`LtX`、`DItx`）：相邻拉丁字大小写不同的次数 / 拉丁字数
        "case_flip": sum(1 for a, b in zip(lat, lat[1:]) if a.isupper() != b.isupper()) / max(1, len(lat)),
        "max_rep": cc.most_common(1)[0][1] / n if s else 0.0, "uniq": len(cc) / n,
        "has_fullwidth_ascii": float(any("！" <= c <= "～" for c in s)),
        "nfkc_changed": float(unicodedata.normalize("NFKC", s) != s),
        "short": short,
        "ascii_only": float(cls["kana"] + cls["han"] + cls["hangul"] == 0),
    }


def features(doc: dict, main_seen: set[int], band) -> list[dict[str, float]]:
    """每个事件一组特征（和 `doc["events"]` 一一对应）。`main_seen` / `band`：主轨上看得见的事件、主轨的字幕带（`offmain.main_visible` / `band_of`）。"""
    W, H = doc["size"]
    reg = {r["index"]: r for r in doc["regions"]}
    count = Counter(e["text"].strip() for e in doc["events"])
    hs = [doc["events"][i]["box"][3] - doc["events"][i]["box"][1] for i in main_seen]
    main_h = statistics.median(hs) if hs else None
    out = []
    for e in doc["events"]:
        b = e["box"]
        w, h = max(1, b[2] - b[0]), max(1, b[3] - b[1])
        rf = reg[e["region"]].get("features", {})
        flags = set(e.get("flags") or ())
        dur = max(0.0, (e["t_end"] - e["t_start"]) / 1e6)
        vert = h > 1.5 * w and len(e["text"]) > 1
        tf = text_features(e["text"])
        single = float(e["n_obs"] <= 1)
        out.append({
            "conf": e["conf"], "log_obs": math.log1p(e["n_obs"]), "log_ind": math.log1p(e["n_independent"]),
            "log_dur": math.log1p(dur), **tf,
            "h_rel_frame": h / H, "w_rel_frame": w / W,
            # 字宽比：横排 = 框宽 / (字高 × 字宽单位)，竖排反过来。纹理误读的框常常和读出来的字数对不上
            "char_aspect": (h / (w * char_units(e["text"]))) if vert else (w / (h * char_units(e["text"]))),
            "vertical": float(vert),
            "h_rel_main": (h / main_h) if main_h else 1.0, "has_main": float(main_h is not None),
            "in_band": float(bool(band and band.holds(b))),
            "cy": (b[1] + b[3]) / 2 / H, "cx": (b[0] + b[2]) / 2 / W,
            "log_text_count": math.log1p(count[e["text"].strip()]),
            "region_log_runs": math.log1p(rf.get("n_runs", 0)), "region_fill_active": rf.get("fill_active", 0.0),
            "region_noise": float(reg[e["region"]]["label"] == "noise"),
            "moving": float("moving" in flags),
            "ui_flag": float(bool({"ui_footprint", "ui_filtered"} & flags)),
            "nameplate": float("nameplate" in flags),
            "main_visible": float(e["id"] in main_seen),
            "short_lowconf": tf["short"] * (1 - e["conf"]),
            "single_obs": single,
            "ascii_short": tf["ascii_only"] * tf["short"],
            "lowconf_single": (1 - e["conf"]) * single,
        })
    return out


class TreeModel:
    """落盘的梯度提升树（sklearn `HistGradientBoostingClassifier` 导出）：基线 + 各树叶值之和，过 sigmoid。**加载不依赖 sklearn**。"""

    def __init__(self, d: dict) -> None:
        if d.get("schema") != SCHEMA:
            raise ValueError(f"模型 schema 是 {d.get('schema')!r}，要 {SCHEMA}")
        self.names: list[str] = d["names"]
        self.base = float(d["baseline"])
        self.trees = [{k: np.asarray(v) for k, v in t.items()} for t in d["trees"]]

    def raw(self, X: np.ndarray) -> np.ndarray:
        X = np.asarray(X, float)
        out = np.full(len(X), self.base)
        rows = np.arange(len(X))
        for t in self.trees:
            node = np.zeros(len(X), int)
            for _ in range(64):                       # 深度上限的保险；深度 3 的树走 3 步就全到叶子
                leaf = t["is_leaf"][node].astype(bool)
                if leaf.all():
                    break
                f = t["feature"][node]
                x = X[rows, np.where(leaf, 0, f)]
                go_left = np.where(np.isnan(x), t["missing_left"][node].astype(bool), x <= t["threshold"][node])
                node = np.where(leaf, node, np.where(go_left, t["left"][node], t["right"][node]))
            out += t["value"][node]
        return out

    def proba(self, X: np.ndarray) -> np.ndarray:
        return 1.0 / (1.0 + np.exp(-self.raw(X)))


_MODEL: TreeModel | None = None


def model() -> TreeModel:
    global _MODEL
    if _MODEL is None:
        _MODEL = TreeModel(json.loads(MODEL_PATH.read_text(encoding="utf-8")))
    return _MODEL


def score(doc: dict, main_seen: set[int], band) -> list[float]:
    """每个事件"不是字"的概率（和 `doc["events"]` 一一对应）。特征名和模型对不上就抛——换了特征忘了重训，不许静默错位。"""
    feats = features(doc, main_seen, band)
    if not feats:
        return []
    m = model()
    if set(m.names) != set(feats[0]):
        raise ValueError(f"textscore 特征和模型对不上：模型多 {sorted(set(m.names) - set(feats[0]))}、"
                         f"代码多 {sorted(set(feats[0]) - set(m.names))}（改了特征要按本模块的说明重训：`--save`）")
    X = np.array([[f[k] for k in m.names] for f in feats], float)
    return [round(float(p), 4) for p in m.proba(X)]


def annotate(doc: dict) -> int:
    """给每个事件写 `junk`（"不是字"的概率），就地改 `doc`。返回 `junk ≥ 0.5` 的事件数（只给日志）。"""
    from flowocr.analyze import offmain
    seen, _, _ = offmain.main_visible(doc)
    band = offmain.band_of([doc["events"][i]["box"] for i in seen])
    ps = score(doc, seen, band)
    for e, p in zip(doc["events"], ps):
        e["junk"] = p
    return sum(p >= 0.5 for p in ps)


# ---------------------------------------------------------------- 训练（要 sklearn，只在开发机上跑）

def export(clf, names: list[str]) -> dict:
    """sklearn `HistGradientBoostingClassifier`（二分类）-> 可 JSON 化的 dict（`TreeModel` 读）。"""
    trees = []
    for (pred,) in clf._predictors:
        n = pred.nodes
        trees.append({"feature": n["feature_idx"].tolist(), "threshold": n["num_threshold"].tolist(),
                      "left": n["left"].tolist(), "right": n["right"].tolist(),
                      "missing_left": n["missing_go_to_left"].astype(int).tolist(),
                      "is_leaf": n["is_leaf"].astype(int).tolist(), "value": n["value"].tolist()})
    return {"schema": SCHEMA, "names": names, "baseline": float(np.ravel(clf._baseline_prediction)[0]), "trees": trees}


GBDT_PARAMS = {"max_depth": 3, "max_iter": 100, "learning_rate": 0.1, "class_weight": "balanced", "random_state": 0}
"""树的超参：留一视频交叉验证上量过的那组（noise-score 计划）。"""


def train(rows: list[dict]) -> dict:
    """rows：`{"f": 特征 dict, "junk": bool}` -> 导出的模型。"""
    from sklearn.ensemble import HistGradientBoostingClassifier
    names = list(rows[0]["f"])
    X = np.array([[r["f"][k] for k in names] for r in rows], float)
    y = np.array([r["junk"] for r in rows])
    clf = HistGradientBoostingClassifier(**GBDT_PARAMS).fit(X, y)
    d = export(clf, names)
    got = TreeModel(d).proba(X)
    want = clf.predict_proba(X)[:, 1]
    if np.abs(got - want).max() > 1e-6:
        raise AssertionError(f"导出的树和 sklearn 对不上：最大差 {np.abs(got - want).max():.2e}")
    return d


JUNK_LABELS = ("icon", "not-text")
KEEP_LABELS = ("text", "garbled", "punct-real")
"""看图标注的标签：前两类是"不是字"（y = 1），后三类是真字（y = 0），`unsure` / 两人不一致的不用（标注说明见 noise-score 计划）。"""


def gt_rows(path: Path) -> list[dict]:
    """标注文件（JSONL，一行一个事件：`tracks` 路径、`id`、`text`、`t_start`、`label`）-> 训练行。
    特征按**当前代码**从 tracks.json 重算（不存特征：改了特征不用重标）；id 上的事件文字和起点都对得上就用它，
    否则（产物重建过）在起点差 < 2 s 的同字事件里取起点最近的、同距时 id 相同的优先——只核文字的话，重建后 id 挪到另一时刻的同字事件上也会过。"""
    from flowocr.analyze import offmain
    from flowocr.artifacts import tracksio
    by_tracks: dict[str, list[dict]] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            g = json.loads(line)
            if g["label"] in JUNK_LABELS + KEEP_LABELS:
                by_tracks.setdefault(g["tracks"], []).append(g)
    rows = []
    from flowocr.paths import data_root
    for tp, gs in by_tracks.items():
        doc = tracksio.load(data_root() / tp)        # 标注里的路径相对数据根
        seen, _, _ = offmain.main_visible(doc)
        feats = features(doc, seen, offmain.band_of([doc["events"][i]["box"] for i in seen]))
        ev = doc["events"]
        for g in gs:
            i = g["id"]
            if i >= len(ev) or ev[i]["text"] != g["text"] or ev[i]["t_start"] != g["t_start"]:
                near = [e for e in ev if e["text"] == g["text"] and abs(e["t_start"] - g["t_start"]) < 2_000_000]
                if not near:
                    raise SystemExit(f"{tp}：找不到标注的事件 {g['text']!r} @ {g['t_start'] / 1e6:.1f}s（产物和标注对不上）")
                i = min(near, key=lambda e: (abs(e["t_start"] - g["t_start"]), e["id"] != g["id"]))["id"]
            rows.append({"f": feats[i], "junk": g["label"] in JUNK_LABELS, "tag": g["tag"], "text": g["text"], "label": g["label"]})
    return rows


def main() -> None:
    import argparse
    ap = argparse.ArgumentParser(description="训练 / 留一视频交叉验证「不是字」的模型（要 sklearn）。")
    ap.add_argument("gt", nargs="+", help="标注文件（JSONL）")
    ap.add_argument("--save", action="store_true", help=f"用全部标注训练并写 {MODEL_PATH.name}")
    a = ap.parse_args()
    rows = [r for p in a.gt for r in gt_rows(Path(p))]
    from sklearn.ensemble import HistGradientBoostingClassifier
    names = list(rows[0]["f"])
    X = np.array([[r["f"][k] for k in names] for r in rows], float)
    y = np.array([r["junk"] for r in rows])
    tags = np.array([r["tag"] for r in rows])
    p = np.zeros(len(rows))
    for t in sorted(set(tags)):
        tr, te = tags != t, tags == t
        p[te] = HistGradientBoostingClassifier(**GBDT_PARAMS).fit(X[tr], y[tr]).predict_proba(X[te])[:, 1]
    print(f"标注 {len(rows)} 条（不是字 {int(y.sum())}），{len(set(tags))} 段素材，留一视频：")
    for thr in (0.3, 0.5, 0.7, 0.85):
        pr = p >= thr
        tp_, fp_ = int((pr & y).sum()), int((pr & ~y).sum())
        print(f"  门 {thr}: 精确率 {tp_ / max(1, tp_ + fp_):.2f}  召回率 {tp_ / max(1, int(y.sum())):.2f}  真字判成不是字 {fp_}")
    if a.save:
        d = train(rows)
        MODEL_PATH.parent.mkdir(exist_ok=True)
        MODEL_PATH.write_text(json.dumps(d, separators=(",", ":")), encoding="utf-8")
        print(f"写了 {MODEL_PATH}（{len(d['trees'])} 棵树、{len(names)} 个特征）")


if __name__ == "__main__":
    main()
