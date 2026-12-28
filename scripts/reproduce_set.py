# -*- coding: utf-8 -*-
"""
复现开关轴（SET 轴）基线 —— 用 IsAutoMode 跑，验证 Boss 等级与伤害
用法: python reproduce_set.py <轴.xlsx>
"""
import sys, json, base64, gzip, http.client
import openpyxl

HOST, PORT = '127.0.0.1', 8080

def load(path):
    wb = openpyxl.load_workbook(path, data_only=True)
    obj = json.loads(gzip.decompress(base64.b64decode(wb['savePage']['A2'].value)).decode('utf-8'))
    pg = obj['playerGroupData']
    return {
        'units': pg['playerData']['playrCharacters'],
        'ub': obj.get('UBExecTime', []),
        'pg': pg,
        'seed': pg['timeLineData'].get('RandomSeed', 666),
        'target': obj.get('totalDamage'),
    }

def build(axis, auto_mode, set_mode):
    pg = axis['pg']
    tl = pg['timeLineData']
    ub = axis['ub']
    # UBExecTimeList: 前5是玩家，第6是boss
    ub_list = ub[:5] if len(ub) >= 5 else ub
    return {
        'PlayerList': axis['units'],
        'EnemyList': [],
        'GuildEnemyList': pg['selectedEnemyIDs'],
        'UBExecTimeList': ub_list,
        'SemanUBExecTimeList': [[],[],[],[],[]],
        'SemanUBSequenceData': [],
        'Settings': {'DataName': tl.get('DataName','默认世界线'), 'UseFixedRandomSeed': True,
                     'RandomSeed': tl.get('RandomSeed',666), 'randomSpecialDatas': []},
        'TalentSkillLevels': pg['talentLevel'],
        'TalentSkillNodeLevels': pg['talentSkill'],
        'MasterSkillNodeLevels': pg['teamSkill'],
        'RoleMastery': pg['roleMastery'],
        'TalentFullInfo': True, 'IsTalentQuest': False, 'ToMaxUnitAttr': False,
        'IsGuildBattle': True, 'BattleTime': 90, 'WaveGroupId': 0, 'SetToggles': [],
        'NeedOnceResult': True, 'CalcStats': 3, 'IsSkipping': True,
        'IsAutoMode': auto_mode, 'IsSetMode': set_mode, 'IsSemanMode': False, 'UseSequenceUB': False,
    }

def sim(req):
    conn = http.client.HTTPConnection(HOST, PORT, timeout=180)
    conn.request('POST', '/simulate', json.dumps([req]), {'Content-Type':'application/json'})
    first = json.loads(conn.getresponse().read().decode())[0]
    return first

if __name__ == '__main__':
    path = sys.argv[1]
    axis = load(path)
    print('目标伤害:', axis['target']/1e4, 'w')
    print('角色:', [u['unitId'] for u in axis['units']])
    print('UB刀数(含boss):', [len(a) for a in axis['ub']])
    for mode_name, auto, setm in [('AUTO模式(IsAuto)', True, False), ('SET模式(IsSet)', False, True), ('手动(都false)', False, False)]:
        r = sim(build(axis, auto, setm))
        if r.get('Stats'):
            dmg = r['Stats']['TotalDamage']
            boss_lv = r['EnemyList'][0].get('level') if r.get('EnemyList') else '?'
            ok = r.get('Success')
            print('%s: %.1fw | boss_level=%s | success=%s' % (mode_name, dmg/1e4, boss_lv, ok))
        else:
            print('%s: 失败 %s' % (mode_name, r.get('Message')))
