from skald_worker.collectors.docs_collector import (
    DocsCollector,
    build_information_search_aliases,
    infer_information_product_id,
)


def test_infer_information_product_id_detects_enterprise_aliases():
    assert infer_information_product_id('Sparrow Enterprise 전수분석', '가이드', '수시분석과 차이 설명') == 'sparrow'


def test_build_information_search_aliases_adds_comparison_variants():
    aliases = build_information_search_aliases(
        '전수분석',
        '기능 안내',
        '전수분석과 수시분석의 차이를 설명하는 문서',
    )

    assert '전수분석 수시분석 차이 비교' in aliases
    assert '전수분석 수시분석 기능 설명' in aliases


def test_item_to_markdown_enriches_information_metadata():
    collector = DocsCollector(base_url='https://spms.example.com')
    item = {
        'id': 321,
        'Name': 'Sparrow Enterprise 전수분석',
        'Type': '기능 안내',
        'Content': '전수분석과 수시분석의 차이를 설명하는 문서입니다.',
        'date_updated': '2026-05-13T10:00:00Z',
    }

    title, content, metadata = collector.item_to_markdown(item, 'information')

    assert title == 'Sparrow Enterprise 전수분석'
    assert '# Sparrow Enterprise 전수분석' in content
    assert metadata['doc_id'] == 'info-321'
    assert metadata['doc_type'] == 'information'
    assert metadata['product_id'] == 'sparrow'
    assert metadata['source_url'] == 'https://spms.example.com/enterprise/information/321'
    assert '전수분석 수시분석 차이 비교' in metadata['search_aliases']
    assert 'Sparrow Enterprise 전수분석' in metadata['title_tokens']
    assert '기능 안내' in metadata['search_text']


def test_information_item_keeps_value_rules_and_attributes():
    collector = DocsCollector(base_url='https://spms.example.com')
    item = {
        'id': 829,
        'Name': '작업 프로파일 이름',
        'Type': '문자열',
        'description': '작업 프로파일의 이름입니다.',
        'date_updated': '2026-12-10T08:12:14.392Z',
        'range': [
            {'type': 'words', 'range': '1-50자', 'message': '50자 이하여야 합니다.'},
            {'type': 'required', 'range': None, 'message': '필수 입력 사항입니다.'},
            {'range': '역할 수의 제한은 없다.'},
            {'type': 'etc', 'range': '', 'message': None},
            {'type': 'etc', 'range': None, 'message': '경로가 존재해야 합니다.'},
            {'type': 'unique', 'range': None, 'message': None},
            {'type': 'unique', 'range': '작업 프로파일 목록에서 유일', 'message': '같은 이름이 이미 존재합니다.'},
        ],
        'properties': ['간단 검색', '수정 가능'],
        'default_value': 0,
        'default_order': '오름차순',
        'null_order': None,
        'issueComments': [{'issueId': 'PROJ-1', 'comment': '변경', 'timestamp': '2026-12-10T00:00:00Z'}],
    }

    _, content, _ = collector.item_to_markdown(item, 'information')

    body = content.split('\n## 값의 범위\n', 1)[1].split('\n## 변경 이력\n', 1)[0]
    assert [line for line in body.split('\n') if line] == [
        '- 1-50자',
        '  - 오류 메시지: 50자 이하여야 합니다.',
        '- 필수',
        '  - 오류 메시지: 필수 입력 사항입니다.',
        '- 역할 수의 제한은 없다.',
        '- 경로가 존재해야 합니다.',
        '- 중복 불가',
        '- 중복 불가: 작업 프로파일 목록에서 유일',
        '  - 오류 메시지: 같은 이름이 이미 존재합니다.',
        '## 정보 속성',
        '- 속성: 간단 검색, 수정 가능',
        '- 기본 값: 0',
        '- 기본 정렬: 오름차순',
    ]


def test_information_item_without_value_rules_has_no_empty_section():
    collector = DocsCollector(base_url='https://spms.example.com')

    _, content, _ = collector.item_to_markdown(
        {'id': 25, 'Name': '프로젝트', 'range': None, 'properties': None}, 'information'
    )

    assert '## 값의 범위' not in content
    assert '## 정보 속성' not in content


def test_information_item_collects_issue_comments_and_linked_issues():
    collector = DocsCollector(base_url='https://spms.example.com')
    item = {
        'id': 654,
        'Name': '전수분석 오류 코드 안내',
        'Type': '기능 안내',
        'Content': '전수분석 중 발생하는 오류 코드를 설명합니다.',
        'date_updated': '2026-06-01T10:00:00Z',
        'issueComments': [
            {
                'issueId': 'PROJ-123',
                'comment': '오류 코드 표를 갱신했습니다.',
                'timestamp': '2026-06-01T09:30:00Z',
                'user': 'author@example.com',
            }
        ],
        'jiras': [{'jira_id': {'issueId': 'PROJ-99'}}],
    }

    _, content, metadata = collector.item_to_markdown(item, 'information')

    assert metadata['linked_issues'] == ['PROJ-99', 'PROJ-123']
    assert '\n## 변경 이력\n' in content
    assert '- 2026-06-01 #PROJ-123: 오류 코드 표를 갱신했습니다.' in content
    assert '\n## 연관 이슈\n' in content
    assert '- PROJ-99, PROJ-123' in content
