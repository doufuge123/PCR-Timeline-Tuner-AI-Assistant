# -*- coding: utf-8 -*-
"""
自动优化开关轴 —— 贪心逐帧微调 + AUTO 切换搜索
策略：
  1. 逐角色逐 UB 帧，尝试 ±1/±2/±3/±5 帧微调，保留伤害提升的
  2. 尝试把「连点」帧切换为 AUTO（即该角色后续自动放 UB）
  3. 多轮迭代，直到收敛
"""
import sys, json, base64, gzip, http.client, copy
import openpyxl

HOST, PORT = '127.0.0.1', 8080
NAMES = ['库露露','卯月','水银','似似花','梦狐']

def load(path):
    wb = openpyxl.load_workbook(path, data_only=True)
    obj = json.loads(gzip.decompress(base64.b64decode(wb['savePage']['A2'].value)).decode('utf-8'))
    pg = obj['playerGroupData']
    return {
        'units': pg['playerData']['playrCharacters'],
        'ub': obj['UBExecTime'],  # 6元素(5玩家+1boss)
        'pg': pg,
    }

def build(axis, ub_list):
    pg = axis['pg']
    tl = pg['timeLineData']
    return {
        'PlayerList': axis['units'], 'EnemyList': [], 'GuildEnemyList': pg['selectedEnemyIDs'],
        'UBExecTimeList': ub_list[:5],
        'SemanUBExecTimeList': [[],[],[],[],[]], 'SemanUBSequenceData': [],
        'Settings': {'DataName': tl.get('DataName','默认世界线'), 'UseFixedRandomSeed': True,
                     'RandomSeed': tl.get('RandomSeed',666), 'randomSpecialDatas': []},
        'TalentSkillLevels': pg['talentLevel'], 'TalentSkillNodeLevels': pg['talentSkill'],
        'MasterSkillNodeLevels': pg['teamSkill'], 'RoleMastery': pg['roleMastery'],
        'TalentFullInfo': True, 'IsTalentQuest': False, 'ToMaxUnitAttr': False,
        'IsGuildBattle': True, 'BattleTime': 90, 'WaveGroupId': 0, 'SetToggles': [],
        'NeedOnceResult': True, 'CalcStats': 3, 'IsSkipping': True,
        'IsAutoMode': False, 'IsSetMode': False, 'IsSemanMode': False, 'UseSequenceUB': False,
    }

def sim(ub_list):
    req = build(AXIS, ub_list)
    conn = http.client.HTTPConnection(HOST, PORT, timeout=180)
    conn.request('POST', '/simulate', json.dumps([req]), {'Content-Type':'application/json'})
    r = json.loads(conn.getresponse().read().decode())[0]
    if not r.get('Stats'):
        return None, r.get('Message')
    return r['Stats']['TotalDamage'], None

if __name__ == '__main__':
    path = sys.argv[1]
    AXIS = load(path)
    ub = [list(a) for a in AXIS['ub']]  # 深拷贝
    base_dmg, _ = sim(ub)
    print('基线: %.1fw' % (base_dmg/1e4))
    best_ub = [list(a) for a in ub]
    best_dmg = base_dmg

    # 逐角色逐帧微调（只调玩家 0~4，不动 boss 第5项）
    offsets = [-3, -2, -1, 1, 2, 3, 5]
    improved = True
    round_no = 0
    while improved and round_no < 3:
        round_no += 1
        improved = False
        for p in range(5):
            for i in range(len(ub[p])):
                for off in offsets:
                    trial = [list(a) for a in best_ub]
                    trial[p][i] = round(trial[p][i] + off)
                    if trial[p][i] < 0 or trial[p][i] > 5400:
                        continue
                    dmg, err = sim(trial)
                    if dmg is None:
                        continue
                    if dmg > best_dmg:
                        best_dmg = dmg
                        best_ub = trial
                        improved = True
                        print('  [轮%d] %s 第%d刀 %+d帧 -> %.1fw (+%.0fw)' % (
                            round_no, NAMES[p], i+1, off, dmg/1e4, (dmg-base_dmg)/1e4))

    print('\n=== 优化结果 ===')
    print('基线: %.1fw' % (base_dmg/1e4))
    print('优化: %.1fw  (+%.0fw)' % (best_dmg/1e4, (best_dmg-base_dmg)/1e4))
    print('新UB时序:')
    for p in range(5):
        print('  %s: %s' % (NAMES[p], [int(x) for x in best_ub[p]]))
