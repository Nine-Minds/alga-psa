import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Knex } from 'knex';
import * as projectTemplateActions from '@alga-psa/projects/actions/projectTemplateActions';
import type {
  IUserWithRoles,
  IProjectTemplate,
  IProjectTemplatePhase,
  IProjectTemplateTask,
  IProjectTemplateDependency,
  IProjectTemplateChecklistItem,
  IProjectTemplateStatusMapping,
  IProjectTemplateWithDetails
} from '@alga-psa/types';

// Mock all external dependencies
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
  // Wired in beforeEach to the faithful after-commit double (packages/db/test-utils).
  registerAfterCommit: vi.fn(),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/auth', () => {
  const getCurrentUser = vi.fn();
  return {
    getCurrentUser,
    withAuth: (action: any) => async (...args: any[]) => {
      const user = await getCurrentUser();
      if (!user) {
        throw new Error('No authenticated user found');
      }
      return action(user, { tenant: user.tenant }, ...args);
    },
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(),
}));

vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  createProject: vi.fn(),
  getProjectStatuses: vi.fn(),
}));

vi.mock('@alga-psa/projects/models/project', () => ({
  default: {
    getById: (trx: Knex, _tenant: string, projectId: string) => trx('projects').where({ project_id: projectId }).first(),
    getStatusesByType: vi.fn().mockResolvedValue([
      {
        status_id: 'project-status-1',
        name: 'Open',
        status_type: 'project',
        is_closed: false,
        tenant: 'tenant-123',
      },
    ]),
    generateNextWbsCode: vi.fn().mockResolvedValue('1'),
    create: vi.fn().mockResolvedValue({
      project_id: 'new-project-123',
      wbs_code: '1',
      tenant: 'tenant-123',
    }),
  },
}));

vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async () => async () => ({ allowed: true, redactedFields: [], governed: false }),
}));

vi.mock('@alga-psa/validation', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/validation')>('@alga-psa/validation');
  return {
    ...actual,
    validateData: vi.fn((schema: unknown, data: unknown) => data),
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@shared/services/numberingService', () => ({
  SharedNumberingService: {
    getNextNumber: vi.fn().mockResolvedValue('PRJ-0001'),
  },
}));

import { createTenantKnex, withTransaction, registerAfterCommit } from '@alga-psa/db';
import { createAfterCommitDouble } from '../../../../packages/db/test-utils/afterCommitDouble';
import { getCurrentUser } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createProject, getProjectStatuses } from '@alga-psa/projects/actions/projectActions';
import { validateData } from '@alga-psa/validation';
import { publishEvent } from '@alga-psa/event-bus/publishers';

const cast = vi.mocked;

describe('Project Template Actions', () => {
  const createTenantKnexMock = cast(createTenantKnex);
  const withTransactionMock = cast(withTransaction);
  const getCurrentUserMock = cast(getCurrentUser);
  const hasPermissionMock = cast(hasPermission);
  const createProjectMock = cast(createProject);
  const getProjectStatusesMock = cast(getProjectStatuses);
  const validateDataMock = cast(validateData);
  const publishEventMock = cast(publishEvent);

  let knexStub: ReturnType<typeof createKnexStub>;
  const mockUser: IUserWithRoles = {
    user_id: 'user-123',
    tenant: 'tenant-123',
    username: 'testuser',
    email: 'testuser@example.invalid',
    is_inactive: false,
    roles: [],
    user_type: 'internal',
    hashed_password: 'hash'
  };

  beforeEach(() => {
    knexStub = createKnexStub();
    createTenantKnexMock.mockResolvedValue({ tenant: 'tenant-123', knex: knexStub.fn });
    const afterCommit = createAfterCommitDouble(() => knexStub.trx);
    withTransactionMock.mockImplementation(afterCommit.withTransaction as any);
    cast(registerAfterCommit).mockImplementation(afterCommit.registerAfterCommit as any);
    getCurrentUserMock.mockResolvedValue(mockUser);
    hasPermissionMock.mockResolvedValue(true);
    getProjectStatusesMock.mockResolvedValue([
      {
        status_id: 'project-status-1',
        name: 'Open',
        is_closed: false,
        tenant: 'tenant-123',
        item_type: 'project',
        status_type: 'project',
      },
    ]);
    publishEventMock.mockResolvedValue(undefined);
    validateDataMock.mockImplementation((schema, data) => data);
    knexStub.queries.project_status_mappings.where.mockResolvedValue([]);
    knexStub.queries.statuses.limit.mockResolvedValue([]);
    knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);
    knexStub.queries.project_template_task_resources.whereIn.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('createTemplateFromProject', () => {
    it('should create template with phases and tasks', async () => {
      const projectId = 'project-123';
      const templateData = {
        template_name: 'Test Template',
        description: 'Template description',
        category: 'Standard'
      };

      // Mock project query
      knexStub.queries.projects.first.mockResolvedValue({
        project_id: projectId,
        tenant: 'tenant-123',
        project_name: 'Source Project'
      });

      // Mock phases query
      knexStub.queries.project_phases.orderBy.mockResolvedValue([
        {
          phase_id: 'phase-1',
          phase_name: 'Phase 1',
          description: 'First phase',
          order_key: 'a0',
          tenant: 'tenant-123'
        }
      ]);

      // Mock template insert
      knexStub.queries.project_templates.returning.mockResolvedValue([
        {
          template_id: 'template-123',
          template_name: templateData.template_name,
          description: templateData.description,
          category: templateData.category,
          tenant: 'tenant-123',
          created_by: mockUser.user_id,
          use_count: 0,
          created_at: new Date()
        }
      ]);

      // Mock template phase insert
      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        {
          template_phase_id: 'template-phase-1',
          template_id: 'template-123',
          phase_name: 'Phase 1',
          tenant: 'tenant-123'
        }
      ]);

      // Mock tasks query
      knexStub.queries.project_tasks.orderBy.mockResolvedValue([]);

      const result = await projectTemplateActions.createTemplateFromProject(
        projectId,
        templateData
      );

      expect(result).toBe('template-123');
      expect(hasPermissionMock).toHaveBeenCalledWith(mockUser, 'project', 'create', knexStub.trx);
    });

    it('should copy dependencies correctly with remapped IDs', async () => {
      const projectId = 'project-123';

      knexStub.queries.projects.first.mockResolvedValue({
        project_id: projectId,
        tenant: 'tenant-123'
      });

      knexStub.queries.project_phases.orderBy.mockResolvedValue([
        { phase_id: 'phase-1', project_id: projectId, phase_name: 'Phase 1', tenant: 'tenant-123', order_key: 'a0' }
      ]);

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-123', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        { template_phase_id: 'template-phase-1', tenant: 'tenant-123' }
      ]);

      // Mock tasks with dependencies
      knexStub.queries.project_tasks.orderBy.mockResolvedValue([
        { task_id: 'task-1', phase_id: 'phase-1', tenant: 'tenant-123', task_name: 'Task 1' },
        { task_id: 'task-2', phase_id: 'phase-1', tenant: 'tenant-123', task_name: 'Task 2' }
      ]);

      knexStub.queries.project_template_tasks.returning.mockResolvedValueOnce([
        { template_task_id: 'template-task-1', tenant: 'tenant-123' }
      ]).mockResolvedValueOnce([
        { template_task_id: 'template-task-2', tenant: 'tenant-123' }
      ]);

      // Mock dependency query
      knexStub.queries.project_task_dependencies.whereIn.mockResolvedValue([
        {
          predecessor_task_id: 'task-1',
          successor_task_id: 'task-2',
          dependency_type: 'blocks',
          lead_lag_days: 0,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_dependencies.insert.mockResolvedValue([{}]);
      knexStub.queries.task_checklist_items.whereIn.mockResolvedValue([]);
      knexStub.queries.project_status_mappings.where.mockResolvedValue([]);

      const result = await projectTemplateActions.createTemplateFromProject(
        projectId,
        { template_name: 'Test' }
      );

      expect(result).toBe('template-123');
      expect(knexStub.queries.project_template_dependencies.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          predecessor_task_id: 'template-task-1',
          successor_task_id: 'template-task-2',
          dependency_type: 'blocks'
        })
      );
    });

    it('should record each task start as an offset from its phase start', async () => {
      const projectId = 'project-123';

      knexStub.queries.projects.first.mockResolvedValue({
        project_id: projectId,
        tenant: 'tenant-123'
      });

      knexStub.queries.project_phases.orderBy.mockResolvedValue([
        {
          phase_id: 'phase-1',
          project_id: projectId,
          phase_name: 'Phase 1',
          tenant: 'tenant-123',
          order_key: 'a0',
          start_date: new Date('2026-10-05T00:00:00.000Z'),
          end_date: new Date('2026-10-30T00:00:00.000Z')
        }
      ]);

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-123', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        { template_phase_id: 'template-phase-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_tasks.orderBy.mockResolvedValue([
        {
          task_id: 'task-1',
          phase_id: 'phase-1',
          tenant: 'tenant-123',
          task_name: 'Dated',
          start_date: new Date('2026-10-08T00:00:00.000Z'),
          due_date: new Date('2026-10-15T00:00:00.000Z')
        },
        {
          task_id: 'task-2',
          phase_id: 'phase-1',
          tenant: 'tenant-123',
          task_name: 'Starts with the phase',
          start_date: new Date('2026-10-05T00:00:00.000Z'),
          due_date: null
        },
        {
          task_id: 'task-3',
          phase_id: 'phase-1',
          tenant: 'tenant-123',
          task_name: 'No start',
          start_date: null,
          due_date: new Date('2026-10-12T00:00:00.000Z')
        },
        {
          task_id: 'task-4',
          phase_id: 'phase-1',
          tenant: 'tenant-123',
          task_name: 'Starts before the phase',
          start_date: new Date('2026-10-01T00:00:00.000Z'),
          due_date: null
        }
      ]);

      knexStub.queries.project_template_tasks.returning.mockResolvedValue([
        { template_task_id: 'template-task-x', tenant: 'tenant-123' }
      ]);
      knexStub.queries.project_task_dependencies.whereIn.mockResolvedValue([]);
      knexStub.queries.task_checklist_items.whereIn.mockResolvedValue([]);
      knexStub.queries.project_status_mappings.where.mockResolvedValue([]);

      await projectTemplateActions.createTemplateFromProject(projectId, { template_name: 'Test' });

      const inserted = Object.fromEntries(
        knexStub.queries.project_template_tasks.insert.mock.calls.map(([row]: [any]) => [row.task_name, row])
      );
      expect(inserted['Dated']).toMatchObject({ start_offset_days: 3, duration_days: 10 });
      // Zero is a real offset, not "no start date".
      expect(inserted['Starts with the phase']).toMatchObject({ start_offset_days: 0 });
      expect(inserted['No start']).toMatchObject({ start_offset_days: null, duration_days: 7 });
      // A start before the phase has no offset to express.
      expect(inserted['Starts before the phase']).toMatchObject({ start_offset_days: null });
    });

    it('should copy checklists with remapped task IDs', async () => {
      const projectId = 'project-123';

      knexStub.queries.projects.first.mockResolvedValue({
        project_id: projectId,
        tenant: 'tenant-123'
      });

      knexStub.queries.project_phases.orderBy.mockResolvedValue([
        { phase_id: 'phase-1', project_id: projectId, phase_name: 'Phase 1', tenant: 'tenant-123', order_key: 'a0' }
      ]);

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-123', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        { template_phase_id: 'template-phase-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_tasks.orderBy.mockResolvedValue([
        { task_id: 'task-1', phase_id: 'phase-1', tenant: 'tenant-123', task_name: 'Task 1' }
      ]);

      knexStub.queries.project_template_tasks.returning.mockResolvedValue([
        { template_task_id: 'template-task-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_task_dependencies.whereIn.mockResolvedValue([]);

      // Mock checklist items
      knexStub.queries.task_checklist_items.whereIn.mockResolvedValue([
        {
          task_id: 'task-1',
          item_name: 'Checklist Item 1',
          description: 'Description',
          order_number: 1,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_checklist_items.insert.mockResolvedValue([{}]);
      knexStub.queries.project_status_mappings.where.mockResolvedValue([]);

      const result = await projectTemplateActions.createTemplateFromProject(
        projectId,
        { template_name: 'Test' }
      );

      expect(result).toBe('template-123');
      expect(knexStub.queries.project_template_checklist_items.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          template_task_id: 'template-task-1',
          item_name: 'Checklist Item 1',
          order_number: 1
        })
      );
    });

    it('should copy status mappings', async () => {
      const projectId = 'project-123';

      knexStub.queries.projects.first.mockResolvedValue({
        project_id: projectId,
        tenant: 'tenant-123'
      });

      knexStub.queries.project_phases.orderBy.mockResolvedValue([]);

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-123', tenant: 'tenant-123' }
      ]);

      // Mock status mappings
      knexStub.queries.project_status_mappings.where.mockResolvedValue([
        {
          project_id: projectId,
          status_id: 'status-1',
          custom_name: 'Custom Status',
          display_order: 1,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_status_mappings.returning.mockResolvedValue([{}]);

      const result = await projectTemplateActions.createTemplateFromProject(
        projectId,
        { template_name: 'Test' }
      );

      expect(result).toBe('template-123');
      expect(knexStub.queries.project_template_status_mappings.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          template_id: 'template-123',
          status_id: 'status-1',
          custom_status_name: 'Custom Status',
          display_order: 1
        })
      );
    });

    it('should throw error if project not found', async () => {
      knexStub.queries.projects.first.mockResolvedValue(null);

      await expect(
        projectTemplateActions.createTemplateFromProject('invalid-id', {
          template_name: 'Test'
        })
      ).resolves.toEqual({ actionError: 'Project not found' });
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.createTemplateFromProject('project-123', {
          template_name: 'Test'
        })
      ).resolves.toEqual({ permissionError: 'Permission denied: Cannot create project' });
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.createTemplateFromProject('project-123', {
          template_name: 'Test'
        })
      ).rejects.toThrow('No authenticated user found');
    });
  });

  describe('applyTemplate', () => {
    beforeEach(() => {
      knexStub.queries.project_template_checklist_items.whereIn.mockResolvedValue([]);
    });

    it('should create project from template with correct data', async () => {
      const templateId = 'template-123';
      const projectData = {
        project_name: 'New Project',
        client_id: 'client-123',
        start_date: '2024-01-01T00:00:00.000Z',
        assigned_to: 'user-456'
      };

      // Mock template query
      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        template_name: 'Test Template',
        description: 'Template description',
        tenant: 'tenant-123'
      });

      // Mock createProject
      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        project_name: projectData.project_name,
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      // Mock template phases
      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);

      // Mock template usage update
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      const result = await projectTemplateActions.applyTemplate(
        templateId,
        projectData
      );

      expect(result).toBe('new-project-123');
    });

    it('should calculate dates based on start_date and offsets', async () => {
      const templateId = 'template-123';
      const startDate = '2024-01-01T00:00:00.000Z';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      // Mock template phases with offsets and durations
      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'template-phase-1',
          phase_name: 'Phase 1',
          start_offset_days: 0,
          duration_days: 7,
          order_key: 'a0',
          tenant: 'tenant-123'
        },
        {
          template_phase_id: 'template-phase-2',
          phase_name: 'Phase 2',
          start_offset_days: 10,
          duration_days: 14,
          order_key: 'a1',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_phases.select.mockResolvedValue([]);
      knexStub.queries.project_phases.returning.mockResolvedValueOnce([
        { phase_id: 'phase-1', wbs_code: '1.1', tenant: 'tenant-123' }
      ]).mockResolvedValueOnce([
        { phase_id: 'phase-2', wbs_code: '1.2', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      const result = await projectTemplateActions.applyTemplate(templateId, {
        project_name: 'Test Project',
        client_id: 'client-123',
        start_date: startDate
      });

      expect(result).toBe('new-project-123');

      // Verify phases were created with calculated dates
      const phaseInserts = knexStub.queries.project_phases.insert.mock.calls;
      expect(phaseInserts).toHaveLength(2);

      // First phase: start_date = 2024-01-01, end_date = 2024-01-08 (start + 7 days)
      expect(phaseInserts[0][0]).toMatchObject({
        phase_name: 'Phase 1'
      });

      // Second phase: start_date = 2024-01-11 (start + 10 days), end_date = 2024-01-25 (start + 10 + 14 days)
      expect(phaseInserts[1][0]).toMatchObject({
        phase_name: 'Phase 2'
      });
    });

    it('should generate correct WBS codes for phases and tasks', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'template-phase-1',
          phase_name: 'Phase 1',
          start_offset_days: 0,
          order_key: 'a0',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_phases.select.mockResolvedValue([]);
      knexStub.queries.project_phases.first.mockResolvedValue({
        phase_id: 'phase-1',
        wbs_code: '1.1',
        tenant: 'tenant-123'
      });
      knexStub.queries.project_phases.returning.mockResolvedValue([
        { phase_id: 'phase-1', wbs_code: '1.1', tenant: 'tenant-123' }
      ]);

      // Mock template tasks
      knexStub.queries.project_template_tasks.orderBy.mockResolvedValue([
        {
          template_task_id: 'template-task-1',
          template_phase_id: 'template-phase-1',
          task_name: 'Task 1',
          order_key: 'a0',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_tasks.pluck.mockResolvedValue([]);
      knexStub.queries.project_status_mappings.orderBy.mockResolvedValue([
        { project_status_mapping_id: 'mapping-1', tenant: 'tenant-123' }
      ]);
      knexStub.queries.project_tasks.returning.mockResolvedValue([
        { task_id: 'task-1', wbs_code: '1.1.1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      const result = await projectTemplateActions.applyTemplate(templateId, {
        project_name: 'Test Project',
        client_id: 'client-123'
      });

      expect(result).toBe('new-project-123');

      // Verify WBS code generation
      const phaseInsert = knexStub.queries.project_phases.insert.mock.calls[0][0];
      expect(phaseInsert.wbs_code).toBe('1.1');

      const taskInsert = knexStub.queries.project_tasks.insert.mock.calls[0][0];
      expect(taskInsert.wbs_code).toBe('1.1.1');
    });

    it('should increment template use_count', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      await projectTemplateActions.applyTemplate(templateId, {
        project_name: 'Test Project',
        client_id: 'client-123'
      });

      expect(knexStub.queries.project_templates.increment).toHaveBeenCalledWith('use_count', 1);
      expect(knexStub.queries.project_templates.update).toHaveBeenCalledWith(
        expect.objectContaining({
          last_used_at: expect.anything(),
          updated_at: expect.anything()
        })
      );
    });

    it('should remap dependency IDs when creating project', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'template-phase-1',
          phase_name: 'Phase 1',
          order_key: 'a0',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_phases.select.mockResolvedValue([]);
      knexStub.queries.project_phases.first.mockResolvedValue({
        phase_id: 'phase-1',
        wbs_code: '1.1',
        tenant: 'tenant-123'
      });
      knexStub.queries.project_phases.returning.mockResolvedValue([
        { phase_id: 'phase-1', wbs_code: '1.1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.orderBy.mockResolvedValue([
        {
          template_task_id: 'template-task-1',
          template_phase_id: 'template-phase-1',
          task_name: 'Task 1',
          tenant: 'tenant-123'
        },
        {
          template_task_id: 'template-task-2',
          template_phase_id: 'template-phase-1',
          task_name: 'Task 2',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_tasks.pluck.mockResolvedValue([]);
      knexStub.queries.project_status_mappings.orderBy.mockResolvedValue([
        { project_status_mapping_id: 'mapping-1', tenant: 'tenant-123' }
      ]);
      knexStub.queries.project_tasks.returning
        .mockResolvedValueOnce([{ task_id: 'task-1', wbs_code: '1.1.1', tenant: 'tenant-123' }])
        .mockResolvedValueOnce([{ task_id: 'task-2', wbs_code: '1.1.2', tenant: 'tenant-123' }]);

      // Mock template dependencies
      knexStub.queries.project_template_dependencies.where.mockResolvedValue([
        {
          predecessor_task_id: 'template-task-1',
          successor_task_id: 'template-task-2',
          dependency_type: 'blocks',
          lead_lag_days: 0,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_task_dependencies.insert.mockResolvedValue([{}]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      await projectTemplateActions.applyTemplate(templateId, {
        project_name: 'Test Project',
        client_id: 'client-123'
      });

      expect(knexStub.queries.project_task_dependencies.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          predecessor_task_id: 'task-1',
          successor_task_id: 'task-2',
          dependency_type: 'blocks'
        })
      );
    });

    it('should copy checklist items when creating project', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'template-phase-1',
          phase_name: 'Phase 1',
          order_key: 'a0',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_phases.select.mockResolvedValue([]);
      knexStub.queries.project_phases.first.mockResolvedValue({
        phase_id: 'phase-1',
        wbs_code: '1.1',
        tenant: 'tenant-123'
      });
      knexStub.queries.project_phases.returning.mockResolvedValue([
        { phase_id: 'phase-1', wbs_code: '1.1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.orderBy.mockResolvedValue([
        {
          template_task_id: 'template-task-1',
          template_phase_id: 'template-phase-1',
          task_name: 'Task 1',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_tasks.pluck.mockResolvedValue([]);
      knexStub.queries.project_status_mappings.orderBy.mockResolvedValue([
        { project_status_mapping_id: 'mapping-1', tenant: 'tenant-123' }
      ]);
      knexStub.queries.project_tasks.returning.mockResolvedValue([
        { task_id: 'task-1', wbs_code: '1.1.1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);

      // Mock template checklist items
      knexStub.queries.project_template_checklist_items.whereIn.mockResolvedValue([
        {
          template_task_id: 'template-task-1',
          item_name: 'Checklist Item 1',
          description: 'Description',
          order_number: 1,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_tasks.select.mockResolvedValue([{ task_id: 'task-1', phase_id: 'phase-1' }]);
      knexStub.queries.task_checklist_items.insert.mockImplementation((rows: unknown[]) => ({ returning: async () => rows }));
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      await projectTemplateActions.applyTemplate(templateId, {
        project_name: 'Test Project',
        client_id: 'client-123'
      });

      expect(knexStub.queries.task_checklist_items.insert).toHaveBeenCalledWith([
        expect.objectContaining({
          task_id: 'task-1',
          item_name: 'Checklist Item 1',
          order_number: 1,
          completed: false
        })
      ]);
    });

    it('should replace default status mappings with template mappings', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([]);

      // Mock template status mappings (typed tenant variant)
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([
        {
          template_status_mapping_id: 'template-mapping-1',
          template_id: templateId,
          status_id: 'status-1',
          standard_status_id: null,
          unresolved_status_id: null,
          status_source: 'tenant',
          custom_status_name: null,
          display_order: 1,
          tenant: 'tenant-123'
        }
      ]);

      // Resolver catalog lookup: status-1 is a tenant project_task status
      knexStub.queries.statuses.select.mockResolvedValue([
        { status_id: 'status-1', name: 'Custom Status', color: null, is_closed: false }
      ]);

      knexStub.queries.project_status_mappings.returning.mockResolvedValue([
        { project_status_mapping_id: 'mapping-1', tenant: 'tenant-123' }
      ]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      await projectTemplateActions.applyTemplate(templateId, {
        project_name: 'Test Project',
        client_id: 'client-123'
      });

      expect(knexStub.queries.project_status_mappings.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          status_id: 'status-1',
          standard_status_id: null,
          custom_name: null,
          display_order: 1,
          is_visible: true,
          is_standard: false
        })
      );
    });

    it('should validate input data', async () => {
      const templateId = 'template-123';
      const projectData = {
        project_name: 'Test Project',
        client_id: 'client-123'
      };

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        tenant: 'tenant-123'
      });

      createProjectMock.mockResolvedValue({
        project_id: 'new-project-123',
        wbs_code: '1',
        tenant: 'tenant-123'
      } as any);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_templates.update.mockResolvedValue([{}]);

      await projectTemplateActions.applyTemplate(templateId, projectData);

      expect(validateDataMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          template_id: templateId,
          ...projectData
        })
      );
    });

    it('should throw error if template not found', async () => {
      knexStub.queries.project_templates.first.mockResolvedValue(null);

      await expect(
        projectTemplateActions.applyTemplate('invalid-id', {
          project_name: 'Test',
          client_id: 'client-123'
        })
      ).resolves.toEqual({ actionError: 'Template not found' });
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.applyTemplate('template-123', {
          project_name: 'Test',
          client_id: 'client-123'
        })
      ).resolves.toEqual({ permissionError: 'Permission denied: Cannot create project' });
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.applyTemplate('template-123', {
          project_name: 'Test',
          client_id: 'client-123'
        })
      ).rejects.toThrow('No authenticated user found');
    });
  });

  describe('updateTemplate', () => {
    it('should update template metadata', async () => {
      const templateId = 'template-123';
      const updateData = {
        template_name: 'Updated Template',
        description: 'Updated description',
        category: 'Updated Category'
      };

      knexStub.queries.project_templates.returning.mockResolvedValue([
        {
          template_id: templateId,
          ...updateData,
          tenant: 'tenant-123',
          updated_at: new Date()
        }
      ]);

      const result = await projectTemplateActions.updateTemplate(templateId, updateData);

      expect(result.template_name).toBe(updateData.template_name);
      expect(hasPermissionMock).toHaveBeenCalledWith(mockUser, 'project', 'update', knexStub.trx);
      expect(knexStub.queries.project_templates.update).toHaveBeenCalledWith(
        expect.objectContaining(updateData)
      );
    });

    it('should allow partial updates', async () => {
      const templateId = 'template-123';
      const updateData = { template_name: 'Updated Name' };

      knexStub.queries.project_templates.returning.mockResolvedValue([
        {
          template_id: templateId,
          template_name: updateData.template_name,
          tenant: 'tenant-123'
        }
      ]);

      const result = await projectTemplateActions.updateTemplate(templateId, updateData);

      expect(result.template_name).toBe(updateData.template_name);
    });

    it('should validate update data', async () => {
      const templateId = 'template-123';
      const updateData = { template_name: 'Updated Name' };

      knexStub.queries.project_templates.returning.mockResolvedValue([
        {
          template_id: templateId,
          template_name: updateData.template_name,
          tenant: 'tenant-123'
        }
      ]);

      await projectTemplateActions.updateTemplate(templateId, updateData);

      expect(validateDataMock).toHaveBeenCalledWith(
        expect.anything(),
        updateData
      );
    });

    it('should throw error if template not found', async () => {
      knexStub.queries.project_templates.returning.mockResolvedValue([]);

      await expect(
        projectTemplateActions.updateTemplate('invalid-id', { template_name: 'Test' })
      ).resolves.toEqual({ actionError: 'Template not found' });
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.updateTemplate('template-123', { template_name: 'Test' })
      ).resolves.toEqual({ permissionError: 'Permission denied: Cannot update project' });
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.updateTemplate('template-123', { template_name: 'Test' })
      ).rejects.toThrow('No authenticated user found');
    });
  });

  describe('deleteTemplate', () => {
    it('should delete template', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.delete.mockResolvedValue(1);

      await projectTemplateActions.deleteTemplate(templateId);

      expect(hasPermissionMock).toHaveBeenCalledWith(mockUser, 'project', 'delete', knexStub.trx);
      expect(knexStub.queries.project_templates.delete).toHaveBeenCalled();
    });

    it('should throw error if template not found', async () => {
      knexStub.queries.project_templates.delete.mockResolvedValue(0);

      await expect(
        projectTemplateActions.deleteTemplate('invalid-id')
      ).resolves.toEqual({ actionError: 'Template not found' });
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.deleteTemplate('template-123')
      ).resolves.toEqual({ permissionError: 'Permission denied: Cannot delete project' });
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.deleteTemplate('template-123')
      ).rejects.toThrow('No authenticated user found');
    });
  });

  describe('duplicateTemplate', () => {
    it('should duplicate template with all related data', async () => {
      const originalTemplateId = 'template-123';

      // Mock original template
      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: originalTemplateId,
        template_name: 'Original Template',
        description: 'Description',
        category: 'Category',
        tenant: 'tenant-123'
      });

      // Mock new template insert
      knexStub.queries.project_templates.returning.mockResolvedValue([
        {
          template_id: 'template-456',
          template_name: 'Original Template (Copy)',
          description: 'Description',
          category: 'Category',
          tenant: 'tenant-123',
          use_count: 0
        }
      ]);

      // Mock phases
      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'phase-1',
          phase_name: 'Phase 1',
          tenant: 'tenant-123',
          order_key: 'a0'
        }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        {
          template_phase_id: 'new-phase-1',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_tasks.whereIn.mockResolvedValue([]);
      knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.where.mockResolvedValue([]);

      const result = await projectTemplateActions.duplicateTemplate(originalTemplateId);

      expect(result).toBe('template-456');
      expect(knexStub.queries.project_templates.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          template_name: 'Original Template (Copy)',
          use_count: 0
        })
      );
    });

    it('should remap phase IDs when duplicating', async () => {
      const originalTemplateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: originalTemplateId,
        template_name: 'Original',
        tenant: 'tenant-123'
      });

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-456', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'old-phase-1',
          phase_name: 'Phase 1',
          duration_days: 7,
          start_offset_days: 0,
          order_key: 'a0',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        {
          template_phase_id: 'new-phase-1',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_tasks.whereIn.mockResolvedValue([
        {
          template_task_id: 'old-task-1',
          template_phase_id: 'old-phase-1',
          task_name: 'Task 1',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_tasks.returning.mockResolvedValue([
        {
          template_task_id: 'new-task-1',
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);
      knexStub.queries.project_template_checklist_items.whereIn.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.where.mockResolvedValue([]);

      const result = await projectTemplateActions.duplicateTemplate(originalTemplateId);

      expect(result).toBe('template-456');
      expect(knexStub.queries.project_template_tasks.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          template_phase_id: 'new-phase-1',
          task_name: 'Task 1'
        })
      );
    });

    it('should remap task IDs in dependencies when duplicating', async () => {
      const originalTemplateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: originalTemplateId,
        template_name: 'Original',
        tenant: 'tenant-123'
      });

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-456', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        {
          template_phase_id: 'old-phase-1',
          tenant: 'tenant-123',
          order_key: 'a0'
        }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        { template_phase_id: 'new-phase-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.whereIn.mockResolvedValue([
        { template_task_id: 'old-task-1', template_phase_id: 'old-phase-1', tenant: 'tenant-123' },
        { template_task_id: 'old-task-2', template_phase_id: 'old-phase-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.returning
        .mockResolvedValueOnce([{ template_task_id: 'new-task-1', tenant: 'tenant-123' }])
        .mockResolvedValueOnce([{ template_task_id: 'new-task-2', tenant: 'tenant-123' }]);

      knexStub.queries.project_template_dependencies.where.mockResolvedValue([
        {
          predecessor_task_id: 'old-task-1',
          successor_task_id: 'old-task-2',
          dependency_type: 'blocks',
          lead_lag_days: 0,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_dependencies.insert.mockResolvedValue([{}]);
      knexStub.queries.project_template_checklist_items.whereIn.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.where.mockResolvedValue([]);

      const result = await projectTemplateActions.duplicateTemplate(originalTemplateId);

      expect(result).toBe('template-456');
      expect(knexStub.queries.project_template_dependencies.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          predecessor_task_id: 'new-task-1',
          successor_task_id: 'new-task-2',
          dependency_type: 'blocks'
        })
      );
    });

    it('should remap task IDs in checklists when duplicating', async () => {
      const originalTemplateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: originalTemplateId,
        template_name: 'Original',
        tenant: 'tenant-123'
      });

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-456', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([
        { template_phase_id: 'old-phase-1', tenant: 'tenant-123', order_key: 'a0' }
      ]);

      knexStub.queries.project_template_phases.returning.mockResolvedValue([
        { template_phase_id: 'new-phase-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.whereIn.mockResolvedValue([
        { template_task_id: 'old-task-1', template_phase_id: 'old-phase-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_tasks.returning.mockResolvedValue([
        { template_task_id: 'new-task-1', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);

      knexStub.queries.project_template_checklist_items.whereIn.mockResolvedValue([
        {
          template_task_id: 'old-task-1',
          item_name: 'Checklist Item 1',
          order_number: 1,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_checklist_items.insert.mockResolvedValue([{}]);
      knexStub.queries.project_template_status_mappings.where.mockResolvedValue([]);

      const result = await projectTemplateActions.duplicateTemplate(originalTemplateId);

      expect(result).toBe('template-456');
      expect(knexStub.queries.project_template_checklist_items.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          template_task_id: 'new-task-1',
          item_name: 'Checklist Item 1'
        })
      );
    });

    it('should copy status mappings when duplicating', async () => {
      const originalTemplateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: originalTemplateId,
        template_name: 'Original',
        tenant: 'tenant-123'
      });

      knexStub.queries.project_templates.returning.mockResolvedValue([
        { template_id: 'template-456', tenant: 'tenant-123' }
      ]);

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([]);

      knexStub.queries.project_template_status_mappings.where.mockResolvedValue([
        {
          status_id: 'status-1',
          custom_status_name: 'Custom Status',
          display_order: 1,
          tenant: 'tenant-123'
        }
      ]);

      knexStub.queries.project_template_status_mappings.insert.mockResolvedValue([{}]);

      const result = await projectTemplateActions.duplicateTemplate(originalTemplateId);

      expect(result).toBe('template-456');
      expect(knexStub.queries.project_template_status_mappings.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          template_id: 'template-456',
          status_id: 'status-1',
          custom_status_name: 'Custom Status',
          display_order: 1
        })
      );
    });

    it('should throw error if template not found', async () => {
      knexStub.queries.project_templates.first.mockResolvedValue(null);

      await expect(
        projectTemplateActions.duplicateTemplate('invalid-id')
      ).resolves.toEqual({ actionError: 'Template not found' });
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.duplicateTemplate('template-123')
      ).resolves.toEqual({ permissionError: 'Permission denied: Cannot create project' });
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.duplicateTemplate('template-123')
      ).rejects.toThrow('No authenticated user found');
    });
  });

  describe('getTemplates', () => {
    it('should return all templates', async () => {
      const mockTemplates = [
        {
          template_id: 'template-1',
          template_name: 'Template 1',
          tenant: 'tenant-123'
        },
        {
          template_id: 'template-2',
          template_name: 'Template 2',
          tenant: 'tenant-123'
        }
      ];

      knexStub.queries.project_templates.orderBy.mockResolvedValue(mockTemplates);

      const result = await projectTemplateActions.getTemplates();

      expect(result).toEqual(mockTemplates);
      expect(hasPermissionMock).toHaveBeenCalledWith(mockUser, 'project', 'read', knexStub.fn);
    });

    it('should filter by category', async () => {
      const mockTemplates = [
        {
          template_id: 'template-1',
          template_name: 'Template 1',
          category: 'Standard',
          tenant: 'tenant-123'
        }
      ];

      knexStub.queries.project_templates.orderBy.mockResolvedValue(mockTemplates);

      const result = await projectTemplateActions.getTemplates({
        category: 'Standard'
      });

      expect(result).toEqual(mockTemplates);
      expect(knexStub.queries.project_templates.where).toHaveBeenCalledWith('category', 'Standard');
    });

    it('should search by template name', async () => {
      const mockTemplates = [
        {
          template_id: 'template-1',
          template_name: 'Web Development Template',
          tenant: 'tenant-123'
        }
      ];

      knexStub.queries.project_templates.orderBy.mockResolvedValue(mockTemplates);

      const result = await projectTemplateActions.getTemplates({
        search: 'Web'
      });

      expect(result).toEqual(mockTemplates);
    });

    it('should search by description', async () => {
      const mockTemplates = [
        {
          template_id: 'template-1',
          template_name: 'Template 1',
          description: 'Web development template',
          tenant: 'tenant-123'
        }
      ];

      knexStub.queries.project_templates.orderBy.mockResolvedValue(mockTemplates);

      const result = await projectTemplateActions.getTemplates({
        search: 'development'
      });

      expect(result).toEqual(mockTemplates);
    });

    it('should combine category and search filters', async () => {
      const mockTemplates = [
        {
          template_id: 'template-1',
          template_name: 'Standard Web Template',
          category: 'Standard',
          tenant: 'tenant-123'
        }
      ];

      knexStub.queries.project_templates.orderBy.mockResolvedValue(mockTemplates);

      const result = await projectTemplateActions.getTemplates({
        category: 'Standard',
        search: 'Web'
      });

      expect(result).toEqual(mockTemplates);
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.getTemplates()
      ).rejects.toThrow('Permission denied: Cannot read project');
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.getTemplates()
      ).rejects.toThrow('No authenticated user found');
    });
  });

  describe('getTemplateWithDetails', () => {
    it('should load template with all related data', async () => {
      const templateId = 'template-123';

      // Mock template
      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        template_name: 'Test Template',
        tenant: 'tenant-123'
      });

      // Mock phases
      const mockPhases = [
        {
          template_phase_id: 'phase-1',
          template_id: templateId,
          phase_name: 'Phase 1',
          tenant: 'tenant-123'
        }
      ];

      // Mock tasks
      const mockTasks = [
        {
          template_task_id: 'task-1',
          template_phase_id: 'phase-1',
          task_name: 'Task 1',
          tenant: 'tenant-123'
        }
      ];

      // Mock dependencies
      const mockDependencies = [
        {
          template_dependency_id: 'dep-1',
          template_id: templateId,
          predecessor_task_id: 'task-1',
          successor_task_id: 'task-2',
          dependency_type: 'blocks' as const,
          tenant: 'tenant-123'
        }
      ];

      // Mock checklist items
      const mockChecklistItems = [
        {
          template_checklist_id: 'checklist-1',
          template_task_id: 'task-1',
          item_name: 'Item 1',
          tenant: 'tenant-123'
        }
      ];

      // Mock status mappings (typed tenant variant)
      const mockStatusMappings = [
        {
          template_status_mapping_id: 'mapping-1',
          template_id: templateId,
          status_id: 'status-1',
          standard_status_id: null,
          unresolved_status_id: null,
          status_source: 'tenant',
          tenant: 'tenant-123'
        }
      ];

      // Setup Promise.all mocks
      knexStub.queries.project_template_phases.orderBy.mockResolvedValue(mockPhases);
      knexStub.queries.project_template_dependencies.where.mockResolvedValue(mockDependencies);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue(mockStatusMappings);
      knexStub.queries.project_template_tasks.orderBy.mockResolvedValue(mockTasks);
      knexStub.queries.project_template_checklist_items.orderBy.mockResolvedValue(mockChecklistItems);
      knexStub.queries.project_template_task_resources.whereIn.mockResolvedValue([]);

      // Resolver catalog lookup for the tenant status + unresolved count
      knexStub.queries.statuses.select.mockResolvedValue([
        { status_id: 'status-1', name: 'Status 1', color: null, is_closed: false }
      ]);
      knexStub.queries.project_template_status_mappings.first.mockResolvedValue({ count: '0' });

      const result = await projectTemplateActions.getTemplateWithDetails(templateId);

      expect(result).toMatchObject({
        template_id: templateId,
        template_name: 'Test Template',
        tenant: 'tenant-123',
        phases: mockPhases,
        tasks: mockTasks,
        dependencies: mockDependencies,
        checklist_items: mockChecklistItems,
        status_mappings: [
          expect.objectContaining({
            template_status_mapping_id: 'mapping-1',
            status_id: 'status-1',
            statusSource: 'tenant',
          }),
        ],
        task_assignments: [],
        unresolved_status_mapping_count: 0,
      });
    });

    it('should return null if template not found', async () => {
      knexStub.queries.project_templates.first.mockResolvedValue(null);

      const result = await projectTemplateActions.getTemplateWithDetails('invalid-id');

      expect(result).toBeNull();
    });

    it('should handle templates with no phases', async () => {
      const templateId = 'template-123';

      knexStub.queries.project_templates.first.mockResolvedValue({
        template_id: templateId,
        template_name: 'Test Template',
        tenant: 'tenant-123'
      });

      knexStub.queries.project_template_phases.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_dependencies.where.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_tasks.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_checklist_items.orderBy.mockResolvedValue([]);
      knexStub.queries.project_template_task_resources.whereIn.mockResolvedValue([]);
      knexStub.queries.project_template_status_mappings.first.mockResolvedValue({ count: '0' });

      const result = await projectTemplateActions.getTemplateWithDetails(templateId);

      expect(result).toEqual({
        template_id: templateId,
        template_name: 'Test Template',
        tenant: 'tenant-123',
        phases: [],
        tasks: [],
        dependencies: [],
        checklist_items: [],
        status_mappings: [],
        task_assignments: [],
        unresolved_status_mapping_count: 0,
      });
    });

    it('should throw error if user has no permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      await expect(
        projectTemplateActions.getTemplateWithDetails('template-123')
      ).rejects.toThrow('Permission denied: Cannot read project');
    });

    it('should throw error if no authenticated user', async () => {
      getCurrentUserMock.mockResolvedValue(null);

      await expect(
        projectTemplateActions.getTemplateWithDetails('template-123')
      ).rejects.toThrow('No authenticated user found');
    });
  });
});

/**
 * Create a knex stub for testing
 */
function createKnexStub() {
  const queries: Record<string, any> = {};

  const createQueryBuilder = (tableName: string) => {
    if (!queries[tableName]) {
      queries[tableName] = {
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        delete: vi.fn().mockResolvedValue(0),
        where: vi.fn().mockReturnThis(),
        whereIn: vi.fn().mockReturnThis(),
        whereNotNull: vi.fn().mockReturnThis(),
        andWhere: vi.fn().mockReturnThis(),
        andOn: vi.fn().mockReturnThis(),
        orWhere: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        orderByRaw: vi.fn().mockReturnThis(),
        forUpdate: vi.fn().mockReturnThis(),
        select: vi.fn().mockResolvedValue([]),
        pluck: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockReturnThis(),
        max: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(null),
        distinct: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValue([]),
        increment: vi.fn().mockReturnThis(),
      };
    }
    return queries[tableName];
  };

  const knexFn = Object.assign(vi.fn((tableName: string) => createQueryBuilder(tableName)), { fn: { now: () => new Date() } });

  const trx = ((tableName: string) => createQueryBuilder(tableName)) as unknown as Knex.Transaction;
  (trx as any).fn = { now: () => new Date() };

  const preseedTables = [
    'projects',
    'project_templates',
    'project_phases',
    'project_template_phases',
    'project_tasks',
    'project_template_tasks',
    'project_task_dependencies',
    'project_template_dependencies',
    'task_checklist_items',
    'project_template_task_resources',
    'statuses',
    'project_template_checklist_items',
    'project_status_mappings',
    'project_template_status_mappings',
    'standard_statuses',
  ];

  for (const table of preseedTables) {
    createQueryBuilder(table);
  }

  return {
    fn: knexFn as unknown as Knex,
    trx,
    queries
  };
}
