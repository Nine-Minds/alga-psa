import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_EXTERNAL_SYSTEMS,
  EXTERNAL_ENTITY_LINK_ENTITY_TYPES,
  EXTERNAL_LINK_OWNER_COLUMNS,
} from '../interfaces/externalSystem.interfaces';
import { externalRealmFromUrl, findBuiltInExternalSystem, renderExternalLinkUrl } from './externalSystems';

const item = (external_id: string, realm: string | null = null, url: string | null = null) =>
  ({ entity_type: 'project_task' as const, external_id, realm, url });
const project = (external_id: string, realm: string | null = null, url: string | null = null) =>
  ({ entity_type: 'project' as const, external_id, realm, url });

describe('tracker systems', () => {
  it.each([
    ['trello', item('nC8QJJoZ'), 'https://trello.com/c/nC8QJJoZ'],
    ['trello', project('dQHqCohZ'), 'https://trello.com/b/dQHqCohZ'],
    ['asana', item('1201', '900'), 'https://app.asana.com/1/900/task/1201'],
    ['asana', project('1100', '900'), 'https://app.asana.com/1/900/project/1100'],
    ['linear', item('ENG-42', 'acme'), 'https://linear.app/acme/issue/ENG-42'],
    ['azure_devops', project('Web Site', 'contoso'), 'https://dev.azure.com/contoso/Web%20Site'],
  ])('%s renders %o', (key, link, expected) => {
    expect(renderExternalLinkUrl(findBuiltInExternalSystem(key), link)).toBe(expected);
  });

  it.each([
    ['a Linear project', 'linear', project('roadmap', 'acme')],
    ['an Azure DevOps work item', 'azure_devops', item('42', 'contoso')],
    ['an Asana task without a workspace', 'asana', item('1201')],
  ])('has no address of its own for %s', (_name, key, link) => {
    expect(renderExternalLinkUrl(findBuiltInExternalSystem(key), link)).toBeNull();
  });

  it.each([
    ['asana', item('1201', null, 'https://app.asana.com/1/900/task/1201'), '900'],
    ['asana', item('1201', null, 'https://app.asana.com/1/900/project/77/task/1201?focus=true'), '900'],
    ['asana', project('1100', null, 'https://app.asana.com/1/900/project/1100'), '900'],
    ['linear', item('ENG-42', null, 'https://linear.app/acme/issue/ENG-42'), 'acme'],
    ['linear', item('ENG-42', null, 'https://linear.app/acme/issue/ENG-42/fix-the-printer'), 'acme'],
    ['azure_devops', item('42', null, 'https://dev.azure.com/contoso/Web%20Site/_workitems/edit/42'), 'contoso'],
    ['azure_devops', project('Web', null, 'https://dev.azure.com/contoso/Web'), 'contoso'],
    ['linear', item('ENG-42', null, 'https://linear.app/issue/ENG-42/fix-the-printer'), null],
    ['linear', item('ENG-42', null, 'https://linear.app/acme/issue/ENG-43/fix-the-printer'), null],
    ['trello', item('nC8QJJoZ', null, 'https://trello.com/c/nC8QJJoZ/1-card'), null],
  ])('%s reads the site of %o', (key, link, expected) => {
    expect(externalRealmFromUrl(findBuiltInExternalSystem(key), link)).toBe(expected);
  });
});

describe('project-level links', () => {
  it('never render through the item template, and never read their site from it', () => {
    for (const definition of BUILT_IN_EXTERNAL_SYSTEMS) {
      const rendered = renderExternalLinkUrl(definition, project('42', 'acme'));
      if (definition.projectUrlTemplate) {
        expect(rendered, definition.key).not.toBe(renderExternalLinkUrl(definition, item('42', 'acme')));
      } else {
        expect(rendered, definition.key).toBeNull();
      }
    }
    const github = findBuiltInExternalSystem('github');
    const url = 'https://github.com/acme/infra/issues/42';
    expect(externalRealmFromUrl(github, item('42', null, url))).toBe('acme/infra');
    expect(externalRealmFromUrl(github, project('42', null, url))).toBeNull();
  });

  it('keep an explicit address', () => {
    expect(renderExternalLinkUrl(findBuiltInExternalSystem('jira'), project('OPS', null, 'https://acme.atlassian.net/projects/OPS')))
      .toBe('https://acme.atlassian.net/projects/OPS');
  });
});

it('declares the owner columns of every link type', () => {
  expect(Object.keys(EXTERNAL_LINK_OWNER_COLUMNS).sort()).toEqual([...EXTERNAL_ENTITY_LINK_ENTITY_TYPES].sort());
});
