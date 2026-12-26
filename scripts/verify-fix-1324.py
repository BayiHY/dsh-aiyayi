# -*- coding: utf-8 -*-
"""One-off verification for preset wording fix v1.32.4.
Reads the PRODUCTION source (install location) from disk as UTF-8; no in-memory roundtrip.
"""
import sys, hashlib, re
import yaml

PROD = r"C:\Users\LH\.dsh\profiles\desktop\node_modules\dsh-aiyayi\cordis.patch.yml"
SRC = r"G:\阿依娅伊\源码\dsh-aiyayi\cordis.patch.yml"

def sha(p):
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()

with open(PROD, "r", encoding="utf-8") as f:
    text = f.read()

# 1. YAML parse — DSH patch uses custom !!js tags; tolerate unknown tags as scalars
class DshLoader(yaml.SafeLoader):
    pass
def _unknown(loader, tag_suffix, node):
    if isinstance(node, yaml.ScalarNode):
        return loader.construct_scalar(node)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node)
    return loader.construct_mapping(node)
DshLoader.add_multi_constructor("tag:yaml.org,2002:", _unknown)
DshLoader.add_multi_constructor("!", _unknown)
data = yaml.load(text, Loader=DshLoader)
# 2. Four presets present
patches = data.get("patches", data) if isinstance(data, dict) else data
ids = []
def collect(node):
    if isinstance(node, dict):
        if "id" in node and isinstance(node["id"], str) and node["id"].startswith("preset-aiyayi"):
            ids.append(node["id"])
        for v in node.values():
            collect(v)
    elif isinstance(node, list):
        for v in node:
            collect(v)
collect(data)
expected = {"preset-aiyayi", "preset-aiyayi-worker", "preset-aiyayi-retriever", "preset-aiyayi-bag"}
found = set(ids)
print("YAML_PARSE: OK")
print("PRESETS:", sorted(found))
print("PRESETS_OK:", expected.issubset(found))

# 3. New wording present (production source readback)
new_checks = {
    "main-list_agents-name": "send_message / interrupt_agent 认的是 list_agents",
    "main-path-example": "agent 名（路径式，如 worker/retriever）",
    "main-uuid-passthrough": "UUID 也能透传但不必背",
    "main-subtree-reach": "send_message 可发给整棵子智能体树的任何一员（含孙代及更深）",
    "worker-name": "把它返回的准确 agent 名（路径式，如 worker/retriever）复制过来",
    "worker-subtree": "send_message 可发给整棵子树的任何一员（含孙代）",
    "line97": "你也能直接给它发消息续（整棵子树都够得着）",
}
for k, needle in new_checks.items():
    print(f"NEW[{k}]:", needle in text)

# 4. Old misleading wording absent
old_checks = {
    "session-id-uuid": "session id（那一长串 UUID）",
    "only-direct-children": "send_message 只能发给你的**直接**子会话",
    "grandchild-no-perm": "那一层归小伙伴管、你没有权限",
    "dont-hard-send": "别自己对着孙代 ID 硬发",
    "worker-cant-reach": "**它够不着你的检索员（孙代），也发不了消息给它**",
    "line97-cant-reach": "那一层归它管、你够不着",
}
for k, needle in old_checks.items():
    print(f"OLD_ABSENT[{k}]:", needle not in text)

# 5. Red-line / private-data scan (generic agent mechanism text, no device-specific private data)
private_patterns = {
    "api_key": r"(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,})",
    "password_assign": r"(?i)password\s*[:=]\s*\S+",
    "token_assign": r"(?i)token\s*[:=]\s*[A-Za-z0-9_\-]{20,}",
    "private_key": r"BEGIN [A-Z ]*PRIVATE KEY",
    "device_path_E": r"[A-Za-z]:\\\\?阿依娅伊\\\\?(记忆|汉化|工具)",
    "phone_number": r"(?<!\d)1[3-9]\d{9}(?!\d)",
}
hits = 0
for k, pat in private_patterns.items():
    m = re.findall(pat, text)
    if m:
        hits += len(m)
        print(f"PRIVATE_HIT[{k}]:", m[:3])
print("PRIVATE_SCAN_HITS:", hits)

# 6. Hash parity
print("SHA_PROD:", sha(PROD))
print("SHA_SRC :", sha(SRC))
print("HASH_PARITY:", sha(PROD) == sha(SRC))
