# CODE LENS — GitHub Copilot 지침

## 프로젝트 목적

CODE LENS는 Manifest V3 Chrome 확장 프로그램이다. 현재 페이지에서 사용자가 선택한 제품·모델·게임 문자열과 링크를 분석해 로컬 데이터 기반 미리보기를 제공한다. 기존 매칭, URL 우선 처리, 링크 Hover, 단일 Shadow DOM 패널, 설정 및 사용자 데이터 기능을 보존한다. 공통 변경 규칙은 [AGENTS.md](./AGENTS.md), 제품 요구사항과 구현 상태는 [PRD.md](./PRD.md)를 따른다.

## 기술과 모듈 흐름

- 별도 빌드 도구나 패키지 관리 설정 없이 바닐라 JavaScript, HTML, CSS로 구성한다.
- `manifest.json`의 콘텐츠 스크립트 순서: `data/products.js` → `data/games.js` → `data/matcher.js` → `data/user-store.js` → `content.js`.
- 데이터 스크립트는 전역 `CODE_LENS_PRODUCTS`, `CODE_LENS_GAMES`, `CODE_LENS_MATCHER`, `CODE_LENS_STORAGE`를 제공한다. Content Script는 기본 데이터와 사용자 데이터를 합쳐 matcher에 입력하고, 반환 타입에 따라 제품·게임·모호함·미검색 UI를 선택한다.
- `popup.html`은 제품·게임 데이터와 user-store를 먼저 불러온 뒤 `popup.js`를 실행한다. `options.html`은 user-store 다음 `options.js`를 불러온다.
- 사용자 데이터와 설정은 `data/user-store.js`의 Chrome Storage 상태 키에 저장된다. `chrome.storage.onChanged`로 열린 페이지의 Content Script가 갱신을 반영한다.
- 콘텐츠 패널은 `content.js`가 현재 페이지에 닫힌 Shadow DOM으로 붙인다. 제품·게임 이미지 처리는 동일 경로를 사용하고, 확장 프로그램 자산은 `chrome.runtime.getURL()`로 해석한다. 이미지 실패 시 텍스트 및 대체 UI를 보존한다.

## 코드 스타일과 데이터 전달

- 기존 파일의 포맷, 네이밍, 한국어 UI 문구와 바닐라 JS/IIFE 패턴을 따른다. 불필요한 프레임워크·추상화·외부 의존성을 추가하지 않는다.
- 공유 규칙·매칭·검증은 기존 모듈에서 처리하고, 팝업/옵션/콘텐츠 스크립트에 중복 로직을 만들지 않는다.
- 내장 데이터는 불변으로 유지하고 사용자가 편집할 수 없게 한다. 사용자 레코드는 저장소 검증을 거쳐서만 저장한다.
- 선택된 텍스트는 기존 정규화·URL 우선 분기·정확 매칭 순서를 유지한다. matcher의 결과 구조와 타입 분기를 변경할 때 모든 호출부와 테스트를 함께 갱신한다.
- DOM 텍스트는 `textContent`와 DOM 생성 API로 표시한다. 페이지 텍스트와 사용자 입력을 HTML로 해석하지 않는다.
- Chrome Storage 호출은 오류(`chrome.runtime.lastError`)를 확인하고 사용자에게 명확히 실패를 알린다. 실패를 빈 데이터 성공처럼 숨기지 않는다.

## Manifest V3 및 API 정책

- 현재 manifest는 `storage` 권한과 `https://ko.wikipedia.org/*`, `https://en.wikipedia.org/*` host permissions를 선언한다. 콘텐츠 스크립트는 `http://*/*`, `https://*/*`에서 `document_idle`에 실행되며 `background.js`가 MV3 service worker다. `tabs`, `scripting`, `debugger` 권한은 없다.
- 현재 확인된 Chrome API는 `chrome.storage.local.get/set/remove`, `chrome.storage.onChanged`, `chrome.runtime.getURL`, `chrome.runtime.sendMessage`, `chrome.runtime.onMessage`, `chrome.runtime.openOptionsPage`, `chrome.runtime.getManifest`, `chrome.runtime.lastError`이다.
- 외부 `fetch`는 F-14 요청에 한해 `background.js`에서 사용한다. Content Script·팝업·옵션은 외부 fetch/XHR를 하지 않는다. Google 검색과 데이터에 있는 공식 URL은 사용자가 링크를 직접 누를 때만 이동한다.
- F-14 요청은 유효한 제품·게임 미리보기 또는 허용된 미등록 선택에서 사용자가 버튼을 누른 경우에만 시작한다. 페이지 URL·DOM·개인 데이터는 보내지 않고, 외부 요청은 Background Service Worker에서만 처리한다. 새 호스트·API·권한을 추가하기 전 사용자 승인을 받고 manifest·테스트·문서를 동기화한다.
- 대상 페이지를 조회하는 fetch/XHR, 임시 탭, 자동 방문, Debugger, 스크린샷, OG/favicon/원격 이미지 요청을 추가하지 않는다. 기존 페이지 DOM과 로컬 데이터만 사용한다.

## UI와 브라우저 이벤트

- 선택 감지 및 링크 Hover 동작을 변경하기 전에 `content.js`의 이벤트 등록·필터·타이머·패널 닫기 흐름을 추적한다.
- URL 선택은 제품/게임 매칭보다 먼저 처리한다. 링크 미리보기는 기존 페이지의 href, 접근성 레이블, 링크 텍스트와 허용된 주변 문맥만 사용한다.
- 패널의 단일 Shadow DOM 구조, ESC/닫기, 화면 가장자리 배치, 모션 감소, 이미지 fallback 및 URL 우선순위를 유지한다.
- 팝업과 옵션 UI는 저장소의 기본값과 검증 로직을 사용한다. 설정값을 UI에만 두지 말고 실제 Content Script 동작과 연결한다.

## 테스트와 작업 절차

1. 수정 전 관련 파일, manifest 스크립트 순서, 기존 테스트와 `git status --short`를 확인한다.
2. 불명확하거나 PRD·코드·요청 사이에 충돌이 있으면 임의로 결정하지 않고 질문한다.
3. 최소 범위로 변경하고 실제 동작 경로를 포함하는 회귀 테스트를 추가한다.
4. 기본 회귀 명령: `node --test tests/*.test.js`.
5. 결과 보고에 테스트 개수/실패 여부와 Chrome 실검증 미수행 여부를 분리해 쓴다.
6. 관련 구현 변경이면 PRD의 상태·제한을 갱신한다. 문서에 아직 구현되지 않은 항목을 완료로 적지 않는다.

테스트 파일은 `tests/content-regression.test.js`, `tests/data-schema.test.js`, `tests/extension-ui.test.js`, `tests/matcher.test.js`, `tests/user-store.test.js`, `tests/wikipedia.test.js`이다. 현재 Node 테스트 93개가 통과했으며 실제 Chrome 통합·Network 검증을 대신하지 않는다. 2026-12-10에 F-14 핵심 Chrome 경로를 확인했으나 나머지 Chrome 검증은 미실시 상태다.
