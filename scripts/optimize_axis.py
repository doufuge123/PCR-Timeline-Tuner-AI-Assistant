# -*- coding: utf-8 -*-
"""
摸轴器轴优化脚本 —— 直接调用 8080 /simulate 服务做轴优化。

用法：
    python optimize_axis.py <轴文件.xlsx> [--baseline]

流程：
    1. 从轴文件 savePage 页解析出完整队伍/练度/UB时序/seed
    2. 构建 BattleSimulationRequest
    3. 发送到 8080 /simulate，拿到伤害
    4. 优化 UB 时序（同帧错开 / 微调帧），目标是比基线多 4kw~6kw
"""
import sys, os, json, base64, gzip, copy, http.client
import openpyxl

HOST = '127.0.0.1'
PORT = 8080

def load_axis(path):
    """解析轴文件，返回 {units, ubExec, settings, boss, seed, names}"""
    wb = openpyxl.load_workbook(path, data_only=True)
    ws = wb['savePage']
    obj = json.loads(gzip.decompress(base64.b64decode(ws['A2'].value)).decode('utf-8'))
    pg = obj['playerGroupData']
    pd = pg['playerData']
    units = pd['playrCharacters']
    ub = pg['UBExecTimeData']
    # 顶层 UBExecTime 含第6项 Boss 的 UB 时序
    top_ub = obj.get('UBExecTime', None)
    boss_ub = top_ub[5] if top_ub and len(top_ub) >= 6 else []
    # boss skill times 从 轴模板 sheet 里雷电行读取（第6项）
    return {
        'units': units,
        'ubExec': ub,
        'bossUb': boss_ub,
        'settings': {
            'talentLevel': pg['talentLevel'],
            'talentSkill': pg['talentSkill'],
            'teamSkill': pg['teamSkill'],
            'roleMastery': pg['roleMastery'],
            'timeLineData': pg['timeLineData'],
            'selectedEnemyIDs': pg['selectedEnemyIDs'],
            'currentGuildMonth': pg['currentGuildMonth'],
            'currentGuildEnemyNum': pg['currentGuildEnemyNum'],
            'currentTurn': pg['currentTurn'],
        },
        'seed': pg['timeLineData'].get('RandomSeed', 666),
        'names': [u.get('PrefabId') for u in units],
    }


def build_request(axis, ub_exec, seed=None):
    """根据轴数据 + 新的 UB 时序，构建请求"""
    settings = axis['settings']
    tl = settings['timeLineData']
    req = {
        'PlayerList': axis['units'],
        'EnemyList': [],
        'GuildEnemyList': settings['selectedEnemyIDs'],
        'UBExecTimeList': ub_exec + [axis.get('bossUb', [])],
        'SemanUBExecTimeList': [[], [], [], [], []],
        'SemanUBSequenceData': [],
        'Settings': {
            'DataName': tl.get('DataName', '默认世界线'),
            'UseFixedRandomSeed': True,
            'RandomSeed': seed if seed is not None else tl.get('RandomSeed', 666),
            'ForceNoCritical_player': tl.get('ForceNoCritical_player', False),
            'ForceNoCritical_enemy': tl.get('ForceNoCritical_enemy', False),
            'ForceIgnoreDodge_player': tl.get('ForceIgnoreDodge_player', False),
            'ForceIgnoreDodge_enemy': tl.get('ForceIgnoreDodge_enemy', False),
            'ForceCritical_player': tl.get('ForceCritical_player', False),
            'randomSpecialDatas': tl.get('randomSpecialDatas', []),
        },
        'TalentSkillLevels': settings['talentLevel'],
        'TalentSkillNodeLevels': settings['talentSkill'],
        'MasterSkillNodeLevels': settings['teamSkill'],
        'RoleMastery': settings['roleMastery'],
        'TalentFullInfo': True,
        'IsTalentQuest': False,
        'ToMaxUnitAttr': False,
        'IsGuildBattle': True,
        'BattleTime': 90,
        'WaveGroupId': 0,
        'SetToggles': [],
        'NeedOnceResult': True,
        'CalcStats': 3,
        'IsSkipping': True,
        'IsAutoMode': False,
        'IsSetMode': False,
        'IsSemanMode': False,
        'UseSequenceUB': False,
    }
    return req


def simulate(req):
    """发送单个请求到 /simulate，返回解析后的结果"""
    body = json.dumps([req])
    conn = http.client.HTTPConnection(HOST, PORT, timeout=180)
    conn.request('POST', '/simulate', body,
                 {'Content-Type': 'application/json'})
    resp = conn.getresponse()
    data = resp.read().decode('utf-8')
    conn.close()
    arr = json.loads(data)
    first = arr[0] if arr else {}
    stats = first.get('Stats', {})
    return {
        'success': first.get('Success', False),
        'message': first.get('Message', ''),
        'totalDamage': stats.get('TotalDamage', 0),
        'ubTime': stats.get('UBTime', None),
        'playerDamageList': stats.get('PlayerDamageList', None),
    }


def fmt_w(dmg):
    return f"{dmg/1e4:.1f}w" if dmg else "0w"


if __name__ == '__main__':
    axis_path = sys.argv[1] if len(sys.argv) > 1 else r'D3-库露露卯月水银似似花梦狐-优化连点轴错开1帧.xlsx'
    axis = load_axis(axis_path)
    print('队伍:', [str(u['PrefabId']) for u in axis['units']])
    print('seed:', axis['seed'])
    print('UB时序(各角色刀数):', [len(a) for a in axis['ubExec']])

    # 基线
    req = build_request(axis, axis['ubExec'])
    print('\n跑基线...')
    r = simulate(req)
    print('基线伤害:', fmt_w(r['totalDamage']), '| success=', r['success'], '| msg=', r['message'][:80])
    if r['ubTime']:
        print('基线各角色刀数:', [len(a) for a in r['ubTime']])
    if r['playerDamageList']:
        print('基线各角色伤害:', [f"{d/1e4:.1f}w" for d in r['playerDamageList']])
