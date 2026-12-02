# HL Desk — Hyperliquid 테스트넷 자동매매 데스크

Hyperliquid 무기한 선물용 자동매매 봇과 실시간 대시보드입니다.

![dashboard](docs/dashboard.png)

**페이퍼(모의) 모드**와 **테스트넷 실주문 모드**만 지원합니다. 메인넷 주문 코드는 의도적으로 넣지 않았습니다.
서명 단계에서도 메인넷 서명을 거부합니다.

```
시세 수집(REST)        6개 신호(seed)          판정            리스크 체크         브로커
allMids / l2Book  →  모멘텀 · 오더플로우  →  가중합 score  →  임계값 · 변동성  →  paper: 모의 체결
recentTrades         펀딩 · OI · 유동성       (−1 ~ +1)        쿨다운 · 동시포지션    testnet: IOC 주문
candles / ctxs       변동성(게이트)          (+선택: LLM 승인/거부)  일일손실 한도        + 거래소 SL/TP 트리거
```

## 빠른 시작 (페이퍼 모드, 키 불필요)

준비물: [Node.js](https://nodejs.org) 22 LTS(20.12 이상), Git

```bash
git clone https://github.com/GeniusKimJ/visualize.git
cd visualize/apps/hl-testnet-desk
npm install
cp .env.example .env        # Windows: copy .env.example .env
npm start                   # → 브라우저에서 http://127.0.0.1:8787
```

- 종료할 때는 터미널에서 `Ctrl+C`를 누릅니다.
- 설정을 바꾸려면 `.env`를 메모장으로 편집한 뒤 다시 `npm start` 하세요.

- 페이퍼 모드는 **메인넷 실시세를 읽기만** 하고, 체결은 내부에서 시뮬레이션합니다.
  수수료 0.045%, 슬리피지, 시간당 펀딩비, 청산가를 반영합니다.
- 시작 후 약 90초 동안은 워밍업입니다. 오더북, OI, 체결 데이터가 모이기 전에는 진입하지 않습니다.
- 상태는 `data/paper-state.json`에 저장되어, 재시작해도 거래 기록과 잔고가 유지됩니다.

## 서버에서 24시간 돌리기 (오라클 클라우드 등 Linux)

Ubuntu / Debian / Oracle Linux, x86_64 또는 ARM(Ampere)을 지원합니다.

```bash
# 1) (권장) Tailscale — 대시보드를 인터넷에 열지 않고 내 기기에서만 보기
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up          # 출력되는 로그인 URL을 열어 같은 계정으로 승인

# 2) HL Desk 설치 (업데이트도 같은 명령)
curl -fsSL https://raw.githubusercontent.com/GeniusKimJ/visualize/ccr-c06e0c5a-hdsur5/apps/hl-testnet-desk/scripts/server/install.sh | sudo bash
```
- `/opt/node`에 Node.js를, `/opt/hl-desk`에 앱을 설치합니다. `hldesk` 사용자로 **systemd 서비스**(`hl-desk`)를 등록하고, 부팅하면 자동으로 시작하며 죽으면 10초 뒤 다시 켭니다.
- Tailscale이 켜져 있으면 대시보드를 **Tailscale IP에만** 연결합니다(`HOST=100.x.x.x`, `REMOTE_ACCESS=1`). 설치가 끝나면 접속 주소와 토큰이 출력됩니다. 공인 IP와 오라클 보안 목록의 포트는 열 필요가 없고, 열지 마세요.
- 다시 실행하면 코드만 갱신하고 `.env`와 `data/`는 유지합니다.

| 작업 | 명령 |
|---|---|
| 로그 보기 | `journalctl -u hl-desk -f` |
| 재시작 | `sudo systemctl restart hl-desk` |
| 설정 변경 | `sudo nano /opt/hl-desk/.env` → 재시작 |
| 토큰 확인 | `sudo grep DASHBOARD_TOKEN /opt/hl-desk/.env` |
| 중지 / 자동시작 해제 | `sudo systemctl disable --now hl-desk` |

- PC의 페이퍼 기록을 이어가려면 PC의 `data\paper-state.json`과 `data\paper-learn.json`을 서버의 `/opt/hl-desk/data/`로 복사한 뒤 `sudo chown -R hldesk:hldesk /opt/hl-desk/data`를 실행하고 재시작하세요.
- **같은 API 키로 PC와 서버를 동시에 테스트넷 모드로 돌리지 마세요.** 주문이 두 번 나갑니다. 페이퍼 모드는 동시에 돌려도 서로 영향이 없습니다.

## 실행 파일(.exe)로 쓰기

Node.js 설치 없이 `HL-Desk.exe` 하나로 실행할 수 있습니다(Node 단일 실행 파일, SEA).

- 실행: `HL-Desk.exe`를 더블클릭하면 콘솔 창이 뜨고 브라우저가 자동으로 열립니다.
- 첫 실행: exe 옆에 `.env`(기본 페이퍼 모드)가 생깁니다. 거래 기록은 `data\`에 저장됩니다.
- 보안 경고: 서명되지 않은 exe라서 SmartScreen 경고가 뜹니다. [추가 정보] → [실행]을 누르세요.
- 직접 빌드: `npm run build:exe` → `dist/HL-Desk-win-x64/` 폴더가 만들어집니다. Windows, Linux 어디서든 빌드할 수 있고, 빌드한 Node와 같은 버전의 node.exe를 자동으로 내려받습니다.

## 테스트넷 실주문 모드

1. https://app.hyperliquid-testnet.xyz 에서 지갑을 연결하고 Faucet으로 테스트 USDC를 받습니다.
   (Faucet 정책상 같은 주소로 메인넷 입금 이력이 필요할 수 있습니다.)
2. https://app.hyperliquid-testnet.xyz/API 에서 **API 지갑**을 생성하고 승인합니다.
   API 지갑은 주문과 취소만 할 수 있고 **출금은 불가능**합니다.
3. `.env`를 다음과 같이 설정합니다.
   ```
   MODE=testnet
   HL_ACCOUNT_ADDRESS=0x메인지갑주소
   HL_API_PRIVATE_KEY=0xAPI지갑개인키
   ```
4. `npm run verify-signing`을 실행합니다. 임시 키로 서명해서 테스트넷이 같은 주소를 복원하는지 확인합니다. 자금이 필요 없습니다.
5. `npm start`

테스트넷 모드의 동작:

- 진입은 슬리피지 1% 범위의 IOC 지정가 주문(사실상 시장가)으로 합니다.
- 체결 직후 **거래소 자체 SL/TP 트리거 주문**(reduce-only)을 겁니다. 봇이 꺼져도 손절은 거래소에 남습니다.
- SL 주문이 거부되면 포지션을 즉시 청산합니다.
- 4초마다 `clearinghouseState`로 실제 포지션과 동기화합니다. 포지션이 사라지면 `userFills`로 손익을 계산해 기록합니다.
- 봇이 열지 않은 기존 포지션은 `EXT`로 표시만 하고 건드리지 않습니다.
- 테스트넷은 호가가 얇고 일부 코인 가격이 깨져 있습니다. mark와 oracle이 5% 이상 차이 나는 코인은 자동으로 제외합니다.
  현재 확인된 정상 코인은 BTC, ETH, BNB, DOGE, NEAR 정도입니다.

## 6개 신호 (모두 휴리스틱, −1 ~ +1)

| 신호 | 계산 | 가중치 |
|---|---|---|
| MOMENTUM | 1분봉 EMA9−EMA21 스프레드 + 5봉 ROC (5분 ATR로 정규화) | 0.30 |
| ORDER FLOW | 최근 체결의 공격적 매수/매도 비율 60% + ±0.5% 호가 잔량 불균형 40% | 0.25 |
| LIQ ZONES | 최근 60봉 스윙 고점/저점을 쓸고 되돌림(sweep & reclaim)하면 역방향 진입. 그 외에는 레인지 위치 기반 평균회귀. **청산맵 데이터가 아닌 근사치** | 0.20 |
| OPEN INTEREST | 약 5분간 OI 증가와 가격 방향이 같으면 추세 확인. OI가 감소하면 약한 역추세 | 0.15 |
| FUNDING | 시간당 펀딩비 기준 역추세. 롱이 과밀하면 숏 쪽으로 기울임 | 0.10 |
| VOLATILITY | 5분 ATR%. 방향은 없고 **게이트**로만 씀. 너무 조용하거나 너무 거칠면 진입 금지, 높으면 비중 절반 | — |

- `score`가 `ENTRY_THRESHOLD`(기본 0.35) 이상이면 진입 후보가 됩니다.
- 화면의 `P(UP)`과 `EDGE`는 score를 변환한 **보정되지 않은 지표**입니다. 실제 승률이 아닙니다.

## 자기 학습 (챔피언 vs 도전자)

봇이 데이터를 쌓아 신호 가중치를 스스로 개선합니다. 다만 **입증되지 않은 변경은 실제 매매에 반영하지 않습니다.**

1. **수집**: 2분마다 코인별로 5개 방향 신호 값을 기록하고, 15분 뒤 실제 가격 변화를 정답으로 붙입니다.
2. **학습**: 하루 1번 최근 7일 데이터로 로지스틱 회귀를 학습합니다. 시간순 70%로 학습하고 30%로 검증해서, **검증 구간에서 현재 가중치보다 나을 때만** 도전자로 채택합니다.
3. **안전장치**: 1회 변경 폭은 신호당 최대 ±0.05, 한 신호의 비중은 최대 50%입니다. 가중치 합은 항상 1입니다.
4. **대결**: 챔피언(실제 매매)과 도전자가 같은 손절·익절·타임스톱 규칙으로 **가상 매매**를 하며 수수료 차감 후 성적을 비교합니다.
5. **교체**: 도전자가 50건 이상에서 평균 성과가 더 좋으면
   - `LEARN=shadow`(기본): 대시보드 **LEARN 탭**에 "승인하면 교체" 표시가 뜨고, **PROMOTE** 버튼을 눌러 교체합니다.
   - `LEARN=auto`: 자동으로 교체합니다.
6. **되돌리기**: LEARN 탭의 **ROLLBACK**으로 이전 가중치로 즉시 복구합니다. 교체 이력이 남습니다.

- 실제 거래 기록(`trades`)에도 진입 시점의 신호 값이 함께 저장됩니다(`signals`).
- 학습 데이터와 가중치는 `data/<mode>-learn.json`에 저장되어 재시작해도 이어집니다.
- **한계**: 학습은 신호에 없는 예측력을 만들어내지 못합니다. 데이터가 쌓이기 전(약 2~3일)에는 학습하지 않습니다.

## 리스크 관리 (기본값)

| 항목 | 기본값 |
|---|---|
| 레버리지 | 3x (하드캡 10x, 코인별 최대 레버리지도 적용) |
| 1회 증거금 | 자산의 20%. 고변동성일 때는 절반 |
| 동시 포지션 | 최대 2개 |
| 손절 / 익절 | 5분 ATR × 1.2 / × 2.0 (손절 최소 0.25%) |
| 타임스톱 | 30분 |
| 신호 반전 | 반대 방향 score가 임계값을 넘으면 청산 |
| 쿨다운 | 청산 후 같은 코인 3분 |
| 일일 손실 한도 | −5% 도달 시 전량 청산하고 그날(UTC) 진입 중지 |
| 대시보드 버튼 | PAUSE / RESUME / KILL SWITCH(전량 청산 + 진입 중지), 포지션별 CLOSE |

## 선택: LLM 판정 — Claude와 Grok 병행

규칙 엔진이 고른 진입 후보를 **Claude와 Grok이 동시에(병렬로)** 검토해 승인 또는 거부 표를 던집니다.
사이즈, 손절, 익절은 바꾸지 않습니다. LLM이 스스로 거래를 만들지도 않습니다.

```
ANTHROPIC_API_KEY=...      # Claude (기본 모델 claude-fable-5-2)
XAI_API_KEY=...            # Grok  (기본 모델 grok-4.7 — xAI 콘솔에서 현재 모델 ID 확인)
LLM_COMBINE=all            # 표를 합치는 방식
```

| LLM_COMBINE | 진입 조건 |
|---|---|
| `all` (기본) | 모든 모델이 승인해야 진입. 가장 보수적 |
| `any` | 하나라도 승인하면 진입 |
| `majority` | 과반이 승인하면 진입 |
| `primary:claude` / `primary:grok` | 지정한 모델만 결정. 나머지는 **섀도 투표**(기록만 함) |

- 키가 있는 모델만 자동으로 참여합니다(`LLM_PROVIDERS=auto`). 키가 하나만 있으면 그 모델 하나로 동작합니다.
- **섀도 추적**: 검토한 모든 후보를 승인 여부와 상관없이 같은 손절, 익절, 타임스톱으로 가상 추적합니다.
  대시보드 **LLM 탭**에 모델별로 "승인한 후보의 평균 결과"와 "거부한 후보의 평균 결과"가 표시됩니다.
  그 차이(**EDGE**)가 플러스면 그 모델이 손실 거래를 잘 걸러내고 있다는 뜻입니다.
- API 오류가 나면 그 모델은 거부로 처리합니다(`LLM_FAIL_POLICY=veto`). Claude 쪽은 거부 응답(refusal)에 대비해 서버 측 fallback(`fallbacks: "default"`)을 켜 두었습니다.
- 비용은 진입 후보마다 모델 수만큼 호출됩니다. 판정 횟수가 많으면 `ENTRY_THRESHOLD`를 높이세요.

## 휴대폰에서 보기 (외부 접속)

`.env`에서 다음 줄을 바꾸고 재시작합니다.
```
REMOTE_ACCESS=1     # 다른 기기에서의 접속 허용
REMOTE_CONTROL=0    # 0 = 외부는 조회만 (기본), 1 = 일시정지·청산·킬스위치도 허용
```
- 처음 켤 때 **접속 토큰(`DASHBOARD_TOKEN`)**이 자동으로 만들어집니다. `.env`에 저장되고, 콘솔에는 휴대폰에서 열 주소가 표시됩니다.
- 그 주소를 휴대폰에서 한 번 열면 토큰이 쿠키로 저장되고, 다음부터는 `http://IP:8787`만 열어도 됩니다.
- **집 밖에서는 Tailscale을 권장합니다.** PC와 휴대폰에 설치하고 같은 계정으로 로그인하면, 콘솔에 `[Tailscale · 외부에서]` 주소가 표시됩니다.
  내 기기끼리만 연결되는 사설망이라 인터넷에 공개되지 않습니다. 공유기 포트포워딩이나 공개 터널은 권장하지 않습니다.
- 이 PC(127.0.0.1)에서의 접속은 토큰 없이 그대로 열립니다. 같은 IP에서 토큰을 8회 틀리면 10분간 차단됩니다.
- Windows 방화벽 창이 뜨면 **개인 네트워크만** 허용하세요.

## AI 채팅 앱에서 명령하기 (MCP)

HL Desk를 **MCP 서버**로 노출합니다. MCP를 지원하는 AI 앱(에이전트 앱, Claude Desktop 등)의 채팅창에서 봇을 조회하고 제어할 수 있습니다.
봇(`HL-Desk.exe` 또는 `npm start`)은 따로 실행 중이어야 합니다. MCP 모드는 실행 중인 봇의 로컬 API(127.0.0.1)로 명령을 전달하는 다리 역할만 합니다.

```json
{ "mcpServers": { "hl-desk": { "command": "C:\\HL-Desk\\HL-Desk.exe", "args": ["--mcp"] } } }
```
소스에서 실행한다면 `"command": "node", "args": ["<경로>/src/main.js", "--mcp"]` 형태입니다.

| 도구 | 기능 |
|---|---|
| `get_status` | 모드, 자산, 손익, 포지션, 파라미터, 코인별 점수, 최근 로그 |
| `recent_trades` | 최근 청산 거래 |
| `llm_review_stats` | Claude / Grok 판정 통계와 섀도 결과(EDGE) |
| `pause_trading` / `resume_trading` | 신규 진입 중지 / 재개 |
| `close_position` | 특정 코인 포지션 청산 |
| `kill_switch` | 전량 청산 + 진입 중지 (`confirm: true` 필요) |
| `set_params` | 진입 기준(0.1–0.9), 최대 포지션(0–5), 레버리지(1–10) 변경. 재시작 전까지 유지 |

## 파일 구조

```
src/
  config.js          환경변수 (.env)
  main.js            진입점 (오류 시 창 유지, --mcp 모드 분기)
  mcp.js             MCP stdio 서버 → 로컬 HTTP API 브리지
  auth.js            외부 접속 토큰 인증, 조회 전용 모드, 잠금
  runtime.js         소스 실행과 exe 실행 경로 처리, 내장 자산
  server.js          HTTP + SSE + 제어 API (기본 127.0.0.1 바인딩)
  engine.js          신호 → 랭킹 → (LLM) → 리스크 → 브로커, 로그와 상태 스냅샷
  market.js          REST 폴링 (분당 가중치 약 800, 한도 1200 이내)
  signals.js         6개 신호와 지표
  llm.js             Claude / Grok 병렬 승인·거부 + 투표 합산
  shadow.js          모든 검토 후보의 가상 추적 (모델별 판정 성적)
  learn.js           자기 학습: 샘플 수집, 로지스틱 회귀, 챔피언·도전자 가상 대결, 승인·롤백
  broker/paper.js    모의 체결
  broker/testnet.js  테스트넷 실주문 + 동기화
  hl/signing.js      EIP-712 + msgpack L1 서명 (메인넷 서명 차단)
  hl/exchange.js     주문, 트리거, 레버리지, 취소 (테스트넷 URL 고정)
  hl/format.js       가격(유효숫자 5자리, 소수 6−szDecimals)과 수량 반올림
public/index.html    대시보드 (단일 파일, 외부 차트 라이브러리 없음)
scripts/verify-signing.js
scripts/server/install.sh   서버 설치·업데이트 (systemd + Tailscale)
test/core.test.js    npm test
```

## 주의

- 이 봇은 **수익을 보장하지 않습니다.** 신호는 공개된 단순 지표의 조합이고, 백테스트도 하지 않았습니다.
  페이퍼나 테스트넷 결과가 좋아도 실거래에서는 슬리피지, 레이턴시, 체결 우선순위 때문에 결과가 달라집니다.
- 메인넷으로 옮기려면 코드 수정이 필요합니다. 그 전에 최소 수 주의 페이퍼 결과, 손실 한도, 세금과 규제를 먼저 검토하세요.
- `.env`(개인키)는 절대 커밋하지 마세요. `.gitignore`에 포함되어 있습니다.
- 클라우드 컨테이너처럼 HTTPS 프록시 뒤에서 실행할 때는 `NODE_USE_ENV_PROXY=1 npm start`로 실행하세요(Node 22.21 이상).
