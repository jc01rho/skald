# 명세 리비전 이력·비교 API

대상 API: `backend/src/api/specRevision.ts` (`GET /specs/revisions`, `GET /specs/revisions/compare`)

수집된 명세는 내용이 바뀔 때마다 새 리비전으로 쌓입니다. 이 두 API로 과거 리비전 목록을 보고 두 리비전의 차이를 확인합니다. 권한과 프로젝트 범위는 `GET /specs/exact`와 같습니다.

수집을 시작하기 전의 CMS 수정 이력은 리비전으로 남아 있지 않습니다. 제품 버전별 변경 내용은 명세 본문의 `버전 별 의견`과 `latest_change_version`에서 확인합니다.

## 공통 파라미터

| 이름         | 필수 | 설명                                                                           |
| ------------ | ---- | ------------------------------------------------------------------------------ |
| `locator`    | 예   | 명세 ID(`spms:function:197`), 기능 코드, URL, 정확한 제목 등 `/specs/exact`와 같은 값 |
| `project_id` | 아니오 | 프로젝트 UUID                                                                |
| `scope_key`  | 아니오 | 기본값 `spms:all`                                                            |

## 리비전 목록 — `GET /specs/revisions`

| 이름     | 기본값 | 설명                                             |
| -------- | ------ | ------------------------------------------------ |
| `limit`  | 50     | 1~200                                            |
| `before` | 없음   | 이 리비전 번호보다 작은 것만 조회 (다음 페이지용) |

최신 리비전부터 반환합니다. `complete`가 `false`이면 마지막 항목의 `revision_number`를 `before`로 넘겨 이어서 조회합니다.

```json
{
    "spec_id": "spms:function:197",
    "title": "이슈 목록 조회",
    "active_revision_id": "<UUID>",
    "revisions": [
        {
            "revision_id": "<UUID>",
            "revision_number": 3,
            "title": "이슈 목록 조회",
            "created_at": "2026-12-17T06:30:00.000Z",
            "content_hash": "<sha256>",
            "source_revision": "2212.1:<sha256>",
            "source_updated_at": "2026-12-17T06:28:46.918Z",
            "source_version": "2212.1",
            "latest_change_version": "2701.1",
            "is_active": true
        }
    ],
    "complete": true
}
```

- `source_version`: CMS의 버전 필드 값입니다. 처음 작성한 버전으로 남아 있는 경우가 많습니다.
- `latest_change_version`: 버전 별 의견과 `source_version` 중 가장 높은 버전입니다. 이 값을 수집하기 전에 쌓인 리비전에서는 `null`입니다.

## 리비전 비교 — `GET /specs/revisions/compare`

| 이름   | 기본값                         | 설명                |
| ------ | ------------------------------ | ------------------- |
| `to`   | 현재 활성 리비전               | 비교할 새 리비전 번호 |
| `from` | `to`보다 작은 번호 중 가장 큰 것 | 비교할 이전 리비전 번호 |

```json
{
    "spec_id": "spms:function:197",
    "title": "이슈 목록 조회",
    "from": { "revision_id": "<UUID>", "revision_number": 2, "created_at": "...", "source_updated_at": "..." },
    "to": { "revision_id": "<UUID>", "revision_number": 3, "created_at": "...", "source_updated_at": "..." },
    "changed_fields": [{ "field": "detail", "before": "...", "after": "..." }],
    "content_changed": true,
    "before_content": "...",
    "after_content": "..."
}
```

- `changed_fields`: SPMS 원본 데이터에서 값이 달라진 최상위 필드입니다. 한쪽에 없는 필드는 `null`로 표시하고, 저장할 때마다 바뀌는 `date_updated`와 `user_updated`는 제외합니다.
- `content_changed`: 수집기가 만든 본문이 달라졌는지를 나타냅니다. 본문 형식만 바뀌면 `changed_fields`가 비어 있어도 `true`일 수 있습니다.

## 오류

| 상태 | 코드                    | 경우                                                         |
| ---- | ----------------------- | ------------------------------------------------------------ |
| 400  | `INVALID_REQUEST`       | 파라미터가 없거나 범위를 벗어남                              |
| 404  | `SPEC_NOT_FOUND`        | `locator`에 맞는 명세가 없음                                 |
| 404  | `REVISION_NOT_FOUND`    | 지정한 리비전이 없거나, 비교할 이전 리비전이 없음            |
| 409  | `AMBIGUOUS_EXACT_MATCH` | 같은 제목의 명세가 여러 개임. 응답의 `candidates`로 다시 조회 |
