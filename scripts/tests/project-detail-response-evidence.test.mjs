import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeResponse } from '../capture-project-detail-response-evidence.mjs';

const markers = {
  projectId: 'fixture-project-id',
  clientId: 'fixture-client-id',
  clientName: 'Fixture client name',
  contactId: 'fixture-contact-id',
};
const fixtureClient = { client_id: markers.clientId, client_name: markers.clientName };
const otherClient = { client_id: 'other-client-id', client_name: 'Other client name' };
const otherProject = 'other-project-id';

const formats = [
  ['JSON', 'application/json', (value) => JSON.stringify(value)],
  ['Flight', 'text/x-component', (value) => '1:' + JSON.stringify(value) + '\n'],
  ['embedded HTML', 'text/html', (value) =>
    '<script>self.__next_f.push(' + JSON.stringify([1, '1:' + JSON.stringify(value) + '\n']) + ')</script>'],
];

for (const [format, contentType, encode] of formats) {
  const summarize = (value) => summarizeResponse(encode(value), contentType, markers);

  test(format + ' distinguishes the fixture project’s client from another project’s client', () => {
    const linked = summarize({ projects: [
      { project_id: markers.projectId, ...fixtureClient },
      { project_id: otherProject, ...otherClient },
    ] });
    const unlinked = summarize({ projects: [
      { project_id: markers.projectId, ...otherClient },
      { project_id: otherProject, ...fixtureClient },
    ] });

    assert.deepEqual(linked.markerHits, unlinked.markerHits);
    assert.deepEqual(linked.shapes[0].matches, [
      'clientId at $.projects[0].client_id',
      'clientName at $.projects[0].client_name',
      'projectId at $.projects[0].project_id',
    ]);
    assert.deepEqual(unlinked.shapes[0].matches, [
      'clientId at $.projects[1].client_id',
      'clientName at $.projects[1].client_name',
      'projectId at $.projects[0].project_id',
    ]);

    for (const value of [...Object.values(markers), ...Object.values(otherClient), otherProject]) {
      assert.equal(JSON.stringify([linked, unlinked]).includes(value), false);
    }
  });

  test(format + ' keeps independent directory contact/client pairs in their own rows', () => {
    const evidence = summarize({
      projects: [{ project_id: markers.projectId }],
      contacts: [
        { contact_name_id: 'different-contact', ...otherClient },
        { contact_name_id: markers.contactId, ...fixtureClient, 'private-key': 'private-value' },
      ],
    });

    assert.deepEqual(evidence.shapes[0].matches, [
      'clientId at $.contacts[1].client_id',
      'clientName at $.contacts[1].client_name',
      'contactId at $.contacts[1].contact_name_id',
      'projectId at $.projects[0].project_id',
    ]);
    assert.ok(evidence.shapes[0].fields.includes('$.contacts[0].client_id'));
    assert.ok(evidence.shapes[0].fields.includes('$.contacts[1].contact_name_id'));
    for (const value of [...Object.values(markers), 'private-key', 'private-value']) {
      assert.equal(JSON.stringify(evidence).includes(value), false);
    }
  });
}
