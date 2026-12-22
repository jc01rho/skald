from skald_worker.collectors import spms_change_history as history


def test_version_sort_key_orders_numeric_versions() -> None:
    assert history.version_sort_key("1.2.3") == (1, 2, 3)
    assert history.version_sort_key(" 10.2\n") == (10, 2)
    assert history.version_sort_key("007") == (7,)
    assert history.version_sort_key("0") == (0,)
    assert history.version_sort_key("1.9") < history.version_sort_key("1.10")
    assert history.version_sort_key("9") < history.version_sort_key("10")
    assert history.version_sort_key("1.0") < history.version_sort_key("1.0.0")


def test_version_sort_key_returns_empty_tuple_for_non_version_labels() -> None:
    for raw in ("", "   ", "FIX-0207", "v1.2", "1.2.3a", "1..2", ".1", "1.", "-1.2", "1 2", "버전 2", "null"):
        assert history.version_sort_key(raw) == ()


def test_normalize_version_comments_sorts_numerically_and_strips() -> None:
    item = {
        "comments": [
            {"version": "2611.1", "contents": "  newer  "},
            {"version": "2605.2", "contents": "older"},
            {"version": "2611.1", "contents": "newer second in source order"},
            {"version": " 2612.1 ", "contents": "newest"},
        ]
    }
    assert history.normalize_version_comments(item) == [
        {"version": "2612.1", "contents": "newest"},
        {"version": "2611.1", "contents": "newer"},
        {"version": "2611.1", "contents": "newer second in source order"},
        {"version": "2605.2", "contents": "older"},
    ]


def test_normalize_version_comments_handles_missing_null_and_odd_values() -> None:
    assert history.normalize_version_comments({}) == []
    assert history.normalize_version_comments({"comments": None}) == []
    assert history.normalize_version_comments({"comments": []}) == []
    odd = {
        "comments": [
            {"version": "", "contents": "no version"},
            {"version": None, "contents": "null version"},
            {"version": "FIX-0207", "contents": "label"},
            {"version": "2.0", "contents": "   "},
            {"version": "2.0", "contents": None},
            {"version": "2.0"},
            {"contents": "missing version"},
            {"version": "1.10", "contents": "1.10"},
            {"version": "1.9", "contents": "1.9"},
        ]
    }
    assert history.normalize_version_comments(odd) == [
        {"version": "1.10", "contents": "1.10"},
        {"version": "1.9", "contents": "1.9"},
        {"version": "", "contents": "no version"},
        {"version": "", "contents": "null version"},
        {"version": "FIX-0207", "contents": "label"},
        {"version": "", "contents": "missing version"},
    ]


def test_list_change_versions_returns_distinct_numeric_versions_newest_first() -> None:
    item = {
        "comments": [
            {"version": "2611.1", "contents": "a"},
            {"version": "2605.2", "contents": "b"},
            {"version": " 2611.1 ", "contents": "c"},
            {"version": " 2612.1 ", "contents": "d"},
            {"version": "1.9", "contents": "e"},
            {"version": "1.10", "contents": "f"},
        ]
    }
    assert history.list_change_versions(item) == ["2612.1", "2611.1", "2605.2", "1.10", "1.9"]


def test_list_change_versions_ignores_missing_null_and_non_numeric_entries() -> None:
    assert history.list_change_versions({}) == []
    assert history.list_change_versions({"comments": None}) == []
    assert history.list_change_versions({"comments": []}) == []
    odd = {
        "comments": [
            {"version": "", "contents": "no version"},
            {"version": None, "contents": "null version"},
            {"version": "FIX-0207", "contents": "label"},
            {"version": "2.0", "contents": "   "},
            {"version": "3.0", "contents": None},
            {"contents": "missing version"},
            {"version": "1.10", "contents": "1.10"},
            {"version": "1.9", "contents": "1.9"},
            {"version": "1.10", "contents": "duplicate"},
        ]
    }
    assert history.list_change_versions(odd) == ["1.10", "1.9"]


def test_latest_change_version_picks_the_newest_numeric_version() -> None:
    item = {
        "version": "2212.1",
        "comments": [
            {"version": "2605.2", "contents": "a"},
            {"version": "2611.1", "contents": "b"},
            {"version": "2611.1", "contents": "c"},
        ],
    }
    assert history.latest_change_version(item) == "2611.1"
    assert history.latest_change_version({"version": " 2612.1 ", "comments": [{"version": "2611.1", "contents": "b"}]}) == "2612.1"
    assert history.latest_change_version({"version": "1.10", "comments": [{"version": "1.9", "contents": "x"}]}) == "1.10"
    assert history.latest_change_version({"version": "9.0", "comments": [{"version": "10.0", "contents": "x"}]}) == "10.0"
    assert history.latest_change_version({"version": "2611.1", "comments": [{"version": "2611.1", "contents": "x"}]}) == "2611.1"
    assert history.latest_change_version({"comments": [{"version": "2605.2", "contents": "a"}]}) == "2605.2"


def test_latest_change_version_handles_missing_null_and_odd_versions() -> None:
    assert history.latest_change_version({}) is None
    assert history.latest_change_version({"version": None, "comments": None}) is None
    assert history.latest_change_version({"version": "", "comments": []}) is None
    assert history.latest_change_version({"version": "   "}) is None
    assert history.latest_change_version({"version": "0", "comments": [{"version": "", "contents": "x"}]}) == "0"
    labelled = {"version": "FIX-0208", "comments": [{"version": "FIX-0207", "contents": "label"}]}
    assert history.latest_change_version(labelled) is None
    assert history.latest_change_version({"version": "FIX-0208", "comments": [{"version": "1.0", "contents": "x"}]}) == "1.0"
    blank_only = {"version": "2.0", "comments": [{"version": "2.0", "contents": "   "}, {"contents": "no version"}]}
    assert history.latest_change_version(blank_only) == "2.0"


def test_normalize_issue_comments_sorts_by_timestamp_descending_and_drops_user() -> None:
    item = {
        "issueComments": [
            {
                "issueId": "SPARROW-12099",
                "comment": "  older  ",
                "timestamp": "2026-12-17T05:46:45.797Z",
                "user": {"email": "a@b.c"},
            },
            {
                "issueId": "SPARROW-12099",
                "comment": "newest",
                "timestamp": "2026-12-17T06:27:38.730Z",
                "user": None,
            },
            {"issueId": "SPARROW-9915", "comment": "middle", "timestamp": "2026-12-17T06:00:00.000Z"},
            {"issueId": "SPARROW-9915", "comment": "middle again", "timestamp": "2026-12-17T06:00:00.000Z"},
        ]
    }
    assert history.normalize_issue_comments(item) == [
        {"issue_id": "SPARROW-12099", "comment": "newest", "timestamp": "2026-12-17T06:27:38.730Z"},
        {"issue_id": "SPARROW-9915", "comment": "middle", "timestamp": "2026-12-17T06:00:00.000Z"},
        {"issue_id": "SPARROW-9915", "comment": "middle again", "timestamp": "2026-12-17T06:00:00.000Z"},
        {"issue_id": "SPARROW-12099", "comment": "older", "timestamp": "2026-12-17T05:46:45.797Z"},
    ]


def test_normalize_issue_comments_handles_missing_null_and_odd_values() -> None:
    assert history.normalize_issue_comments({}) == []
    assert history.normalize_issue_comments({"issueComments": None}) == []
    assert history.normalize_issue_comments({"issueComments": []}) == []
    odd = {
        "issueComments": [
            {"issueId": "SPARROW-1", "comment": "   ", "timestamp": "2026-01-03T00:00:00.000Z"},
            {"issueId": "SPARROW-1", "comment": None, "timestamp": "2026-01-03T00:00:00.000Z"},
            {"issueId": "SPARROW-1", "timestamp": "2026-01-03T00:00:00.000Z"},
            {
                "issueId": "SPARROW-2",
                "comment": "  keep me  ",
                "timestamp": "2026-01-02T00:00:00.000Z",
                "user": {"email": "x@y.z"},
            },
            {
                "issueId": "SPARROW-3",
                "comment": "line one\nline two",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "user": {"email": "z@y.x"},
            },
        ]
    }
    assert history.normalize_issue_comments(odd) == [
        {"issue_id": "SPARROW-2", "comment": "keep me", "timestamp": "2026-01-02T00:00:00.000Z"},
        {"issue_id": "SPARROW-3", "comment": "line one\nline two", "timestamp": "2026-01-01T00:00:00.000Z"},
    ]


def test_normalize_linked_issues_collects_distinct_keys_from_every_field() -> None:
    item = {
        "jiras": [
            {"jira_id": {"issueId": "SPARROW-100"}},
            {"jira_id": {"issueId": "SPARROW-9"}},
            {"jira_id": {"issueId": "SPARROW-100"}},
        ],
        "jira_issues": [{"id": "SPARROW-20"}, {"id": "SPARROW-9"}],
        "jira": ["OTHER-2", "SPARROW-20", "AAA-1000"],
        "issueComments": [
            {"issueId": "OTHER-10", "comment": "x", "timestamp": "2026-01-01T00:00:00.000Z"},
            {"issueId": "SPARROW-100", "comment": "y", "timestamp": "2026-01-02T00:00:00.000Z"},
        ],
    }
    assert history.normalize_linked_issues(item) == [
        "AAA-1000",
        "OTHER-2",
        "OTHER-10",
        "SPARROW-9",
        "SPARROW-20",
        "SPARROW-100",
    ]


def test_normalize_linked_issues_handles_missing_null_and_odd_values() -> None:
    assert history.normalize_linked_issues({}) == []
    assert (
        history.normalize_linked_issues({"jiras": None, "jira_issues": None, "jira": None, "issueComments": None}) == []
    )
    assert history.normalize_linked_issues({"jira_issues": []}) == []
    odd = {
        "jiras": [
            {"jira_id": {"issueId": ""}},
            {"jira_id": {"issueId": "   "}},
            {"jira_id": None},
            {"jira_id": {"issueId": "  SPARROW-7  "}},
        ],
        "jira_issues": [{"id": None}, {"id": ""}],
        "jira": ["", "   ", None, "SPARROW-7"],
        "issueComments": [{"issueId": "SPARROW-7"}, {"issueId": ""}, {"comment": "no issue"}],
    }
    assert history.normalize_linked_issues(odd) == ["SPARROW-7"]


def test_normalize_input_information_returns_entries_in_source_order() -> None:
    item = {
        "input_list": [
            {
                "id": 12,
                "functional_specification_id": {"id": 5},
                "Information_Definition_id": {"id": 2, "Name": "사용자 ID", "properties": ["고유값", "필터 가능"]},
            },
            {
                "id": 13,
                "functional_specification_id": {"id": 5},
                "Information_Definition_id": {"id": 1, "Name": "사용자 이름", "properties": ["수정 가능"]},
            },
            {
                "id": 2140,
                "functional_specification_id": {"id": 5},
                "Information_Definition_id": {
                    "id": 3214,
                    "Name": "사용자별 장기 미접속 비활성화 기간",
                    "properties": ["수정 가능", "Nullable", "일괄 수정 가능"],
                },
            },
        ]
    }
    assert history.normalize_input_information(item) == [
        {"information_spms_id": "2", "title": "사용자 ID", "properties": ["고유값", "필터 가능"]},
        {"information_spms_id": "1", "title": "사용자 이름", "properties": ["수정 가능"]},
        {
            "information_spms_id": "3214",
            "title": "사용자별 장기 미접속 비활성화 기간",
            "properties": ["수정 가능", "Nullable", "일괄 수정 가능"],
        },
    ]


def test_normalize_input_information_handles_missing_null_and_odd_values() -> None:
    assert history.normalize_input_information({}) == []
    assert history.normalize_input_information({"input_list": None}) == []
    assert history.normalize_input_information({"input_list": []}) == []
    odd = {
        "input_list": [
            {"id": 19, "functional_specification_id": {"id": 5}, "Information_Definition_id": None},
            {"id": 20, "functional_specification_id": {"id": 5}},
            {"id": 21, "Information_Definition_id": {"id": 7, "Name": "빈 속성", "properties": None}},
            {"id": 22, "Information_Definition_id": {"id": 8, "Name": "속성 없음"}},
            {"id": 23, "Information_Definition_id": {"id": 0, "Name": None, "properties": []}},
            {"id": 24, "Information_Definition_id": {"id": 8, "Name": "속성 없음", "properties": ["중복"]}},
        ]
    }
    assert history.normalize_input_information(odd) == [
        {"information_spms_id": "7", "title": "빈 속성", "properties": []},
        {"information_spms_id": "8", "title": "속성 없음", "properties": []},
        {"information_spms_id": "0", "title": "", "properties": []},
        {"information_spms_id": "8", "title": "속성 없음", "properties": ["중복"]},
    ]


def test_render_version_comments_groups_entries_under_sorted_versions() -> None:
    item = {
        "comments": [
            {"version": "2611.1", "contents": "  newer  "},
            {"version": "2605.2", "contents": "older"},
            {"version": "2611.1", "contents": "newer second in source order"},
            {"version": " 2612.1 ", "contents": "newest"},
        ]
    }
    assert history.render_version_comments(item) == [
        "\n## 버전 별 의견\n",
        "### 2612.1",
        "- newest",
        "### 2611.1",
        "- newer",
        "- newer second in source order",
        "### 2605.2",
        "- older",
    ]


def test_render_version_comments_handles_missing_null_odd_and_multiline_values() -> None:
    assert history.render_version_comments({}) == []
    assert history.render_version_comments({"comments": None}) == []
    assert history.render_version_comments({"comments": []}) == []
    assert history.render_version_comments({"comments": [{"version": "2.0", "contents": "   "}]}) == []
    assert history.render_version_comments({"comments": [{"version": "FIX-0207", "contents": "label"}]}) == [
        "\n## 버전 별 의견\n",
        "### FIX-0207",
        "- label",
    ]
    item = {
        "comments": [
            {"version": None, "contents": "null version"},
            {"contents": "missing version"},
            {"version": "1.9", "contents": "line one\n## not a heading\n\nline three"},
            {"version": "1.10", "contents": "1.10"},
            {"version": "2.0", "contents": None},
        ]
    }
    assert history.render_version_comments(item) == [
        "\n## 버전 별 의견\n",
        "### 1.10",
        "- 1.10",
        "### 1.9",
        "- line one",
        "    ## not a heading",
        "",
        "    line three",
        "### 버전 미지정",
        "- null version",
        "- missing version",
    ]


def test_render_issue_comments_renders_newest_first_with_dates_and_indented_continuations() -> None:
    item = {
        "issueComments": [
            {
                "issueId": "SPARROW-12099",
                "comment": "  older  ",
                "timestamp": "2026-12-17T05:46:45.797Z",
                "user": {"email": "a@b.c"},
            },
            {"issueId": "SPARROW-9915", "comment": "newest", "timestamp": "2026-12-17T06:27:38.730Z"},
            {
                "issueId": "SPARROW-12099",
                "comment": "line one\n## not a heading\n\nline three",
                "timestamp": "2026-12-17T06:00:00.000Z",
            },
        ]
    }
    assert history.render_issue_comments(item) == [
        "\n## 변경 이력\n",
        "- 2026-12-17 #SPARROW-9915: newest",
        "- 2026-12-17 #SPARROW-12099: line one",
        "    ## not a heading",
        "",
        "    line three",
        "- 2026-12-17 #SPARROW-12099: older",
    ]


def test_render_issue_comments_handles_missing_null_and_odd_values() -> None:
    assert history.render_issue_comments({}) == []
    assert history.render_issue_comments({"issueComments": None}) == []
    assert history.render_issue_comments({"issueComments": []}) == []
    blank = {"issueComments": [{"issueId": "SPARROW-1", "comment": "   ", "timestamp": "2026-01-01T00:00:00.000Z"}]}
    assert history.render_issue_comments(blank) == []
    odd = {
        "issueComments": [
            {"issueId": "SPARROW-2", "comment": " short date ", "timestamp": "2026"},
            {"issueId": "SPARROW-3", "comment": "no timestamp"},
            {"issueId": "", "comment": "no issue", "timestamp": "2026-01-01"},
            {"comment": "neither", "timestamp": "2026-01-01"},
        ]
    }
    assert history.render_issue_comments(odd) == [
        "\n## 변경 이력\n",
        "- 2026-01-01 #: no issue",
        "- 2026-01-01 #: neither",
        "- 2026 #SPARROW-2: short date",
        "-  #SPARROW-3: no timestamp",
    ]


def test_render_linked_issues_renders_sorted_keys_as_one_line() -> None:
    item = {
        "jiras": [{"jira_id": {"issueId": "SPARROW-100"}}, {"jira_id": {"issueId": "SPARROW-9"}}],
        "jira_issues": [{"id": "SPARROW-20"}, {"id": "SPARROW-9"}],
        "jira": ["OTHER-2", "SPARROW-20", "AAA-1000"],
        "issueComments": [
            {"issueId": "OTHER-10", "comment": "x", "timestamp": "2026-01-01T00:00:00.000Z"},
            {"issueId": "SPARROW-100", "comment": "y", "timestamp": "2026-01-02T00:00:00.000Z"},
        ],
    }
    assert history.render_linked_issues(item) == [
        "\n## 연관 이슈\n",
        "- AAA-1000, OTHER-2, OTHER-10, SPARROW-9, SPARROW-20, SPARROW-100",
    ]
    assert history.render_linked_issues({"jira": ["OTHER-2", "SPARROW-7"]}) == [
        "\n## 연관 이슈\n",
        "- OTHER-2, SPARROW-7",
    ]


def test_render_linked_issues_handles_missing_null_and_odd_values() -> None:
    assert history.render_linked_issues({}) == []
    assert history.render_linked_issues({"jiras": [], "jira_issues": [], "jira": [], "issueComments": []}) == []
    nulls = {"jiras": None, "jira_issues": None, "jira": None, "issueComments": None}
    assert history.render_linked_issues(nulls) == []
    odd = {
        "jiras": [
            {"jira_id": {"issueId": ""}},
            {"jira_id": {"issueId": "   "}},
            {"jira_id": None},
            {"jira_id": {"issueId": "  SPARROW-7  "}},
        ],
        "jira_issues": [{"id": None}, {"id": ""}],
        "jira": ["", "   ", None, "SPARROW-7"],
        "issueComments": [{"issueId": "SPARROW-7"}, {"issueId": ""}, {"comment": "no issue"}],
    }
    assert history.render_linked_issues(odd) == ["\n## 연관 이슈\n", "- SPARROW-7"]


def test_render_input_information_renders_links_with_properties_in_source_order() -> None:
    item = {
        "input_list": [
            {
                "id": 12,
                "functional_specification_id": {"id": 5},
                "Information_Definition_id": {"id": 2, "Name": "사용자 ID", "properties": ["고유값", "필터 가능"]},
            },
            {
                "id": 13,
                "functional_specification_id": {"id": 5},
                "Information_Definition_id": {"id": 1, "Name": "사용자 이름", "properties": ["수정 가능"]},
            },
            {
                "id": 2140,
                "functional_specification_id": {"id": 5},
                "Information_Definition_id": {"id": 3214, "Name": "장기 미접속 기간", "properties": ["Nullable"]},
            },
        ]
    }
    assert history.render_input_information(item) == [
        "\n## 입력 정보\n",
        "- [사용자 ID](/information/2)",
        "  - 속성: 고유값, 필터 가능",
        "- [사용자 이름](/information/1)",
        "  - 속성: 수정 가능",
        "- [장기 미접속 기간](/information/3214)",
        "  - 속성: Nullable",
    ]


def test_render_input_information_handles_missing_null_and_odd_values() -> None:
    assert history.render_input_information({}) == []
    assert history.render_input_information({"input_list": None}) == []
    assert history.render_input_information({"input_list": []}) == []
    skipped = {
        "input_list": [
            {"id": 19, "functional_specification_id": {"id": 5}, "Information_Definition_id": None},
            {"id": 20, "functional_specification_id": {"id": 5}},
        ]
    }
    assert history.render_input_information(skipped) == []
    odd = {
        "input_list": [
            {"id": 21, "Information_Definition_id": {"id": 7, "Name": "빈 속성", "properties": None}},
            {"id": 22, "Information_Definition_id": {"id": 8, "Name": "속성 없음"}},
            {"id": 23, "Information_Definition_id": {"id": 0, "Name": None, "properties": []}},
            {"id": 24, "Information_Definition_id": {"id": 9, "Name": "하나", "properties": ["단일"]}},
        ]
    }
    assert history.render_input_information(odd) == [
        "\n## 입력 정보\n",
        "- [빈 속성](/information/7)",
        "- [속성 없음](/information/8)",
        "- [](/information/0)",
        "- [하나](/information/9)",
        "  - 속성: 단일",
    ]
