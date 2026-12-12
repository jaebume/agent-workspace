#!/usr/bin/env bash
# 동시성 검증 (MariaDB). schema.sql + schema_smoke.sql 적용 후 실행.
#   (1) 같은 job을 두 Bridge가 동시에 claim → 1개만 성공 (READ COMMITTED, REPEATABLE READ 둘 다)
#   (2) stream_counter 순번 = 커밋 순서 (앞 트랜잭션 커밋 전에는 뒤 트랜잭션이 대기)
#   (3) 대조군: AUTO_INCREMENT는 커밋 순서와 다를 수 있음을 재현 (R-01의 근거)
# 사용: MDB="mariadb -h <host> -u <user> -p<pw> <db>" ./race_test.sh
set -euo pipefail
MDB=${MDB:-mariadb aw}
work=$(mktemp -d)
trap 'rm -f "$work/race_a.out" "$work/seq_a.out"; rmdir "$work"' EXIT
q() { $MDB -N -B -e "SET SESSION time_zone='+00:00'; $1"; }

claim_race() {
  local iso=$1 id=$2
  q "INSERT INTO jobs (id, project_id, room_id, kind, assignee_agent_id, instruction, idempotency_key, expires_at, created_by_type, created_by_id)
     VALUES ('$id', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000b1',
             'reply','research-agent','race','race-$id', UTC_TIMESTAMP(6) + INTERVAL 1 HOUR,'user','u')"
  local CLAIM="UPDATE jobs SET status='running' WHERE id='$id' AND status='queued'; SELECT ROW_COUNT();"
  ( q "SET SESSION TRANSACTION ISOLATION LEVEL $iso; START TRANSACTION; $CLAIM DO SLEEP(2); COMMIT;" > "$work/race_a.out" ) &
  sleep 0.5
  local B; B=$(q "SET SESSION TRANSACTION ISOLATION LEVEL $iso; START TRANSACTION; $CLAIM COMMIT;" | tail -1)
  wait
  local A; A=$(head -1 "$work/race_a.out")
  echo "[$iso] session A affected=$A, session B affected=$B"
  [[ "$A" == "1" && "$B" == "0" ]] && echo "OK race 1 ($iso): only one claim succeeded" || { echo "FAIL race 1 ($iso)"; exit 1; }
}
claim_race "READ COMMITTED"  "00000000-0000-7000-8000-00000000ff01"
claim_race "REPEATABLE READ" "00000000-0000-7000-8000-00000000ff02"

# (2) 카운터 순번 직렬화
( q "START TRANSACTION; UPDATE stream_counter SET last_seq = LAST_INSERT_ID(last_seq + 1) WHERE id = 1; SELECT LAST_INSERT_ID(); DO SLEEP(2); COMMIT;" | head -1 > "$work/seq_a.out" ) &
sleep 0.5
START=$(date +%s.%N)
SB=$(q "START TRANSACTION; UPDATE stream_counter SET last_seq = LAST_INSERT_ID(last_seq + 1) WHERE id = 1; SELECT LAST_INSERT_ID(); COMMIT;" | head -1)
END=$(date +%s.%N)
wait
SA=$(cat "$work/seq_a.out"); WAITED=$(awk -v start="$START" -v end="$END" 'BEGIN {print end - start}')
echo "counter: A seq=$SA, B seq=$SB, B waited ${WAITED}s"
[[ "$SB" -eq $((SA+1)) ]] && awk -v elapsed="$WAITED" 'BEGIN {exit !(elapsed > 1.0)}' && echo "OK race 2: seq order == commit order" || { echo "FAIL race 2"; exit 1; }

# (3) 대조군: AUTO_INCREMENT. A가 먼저 번호를 받고 늦게 커밋, B가 나중 번호로 먼저 커밋.
#     B 커밋 직후 "id > 0" 커서로 읽으면 B만 보임 → 커서를 B의 id로 저장하면 A는 영원히 누락.
q "CREATE TABLE IF NOT EXISTS ai_demo (id BIGINT AUTO_INCREMENT PRIMARY KEY, who CHAR(1)) ENGINE=InnoDB; TRUNCATE ai_demo;"
( q "START TRANSACTION; INSERT INTO ai_demo (who) VALUES ('A'); DO SLEEP(2); COMMIT;" ) &
sleep 0.5
q "INSERT INTO ai_demo (who) VALUES ('B');"
SEEN=$(q "SELECT GROUP_CONCAT(CONCAT(who, id) ORDER BY id) FROM ai_demo WHERE id > 0")
wait
echo "AUTO_INCREMENT reader saw while A in flight: $SEEN (A1 not visible, B2 visible → cursor would skip A1)"
[[ "$SEEN" == "B2" ]] && echo "OK race 3: AUTO_INCREMENT gap reproduced (why events.seq does not use it)" || { echo "FAIL race 3: not reproduced ($SEEN)"; exit 1; }
q "DROP TABLE ai_demo;"
