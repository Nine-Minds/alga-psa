/** The refusals a project authorization decision or tag target check raises. Anything else is a fault. */
export function isProjectAccessDenial(error: unknown): boolean {
  return error instanceof Error
    && (error.message === 'Project not found' || error.message === 'Permission denied' || error.message.startsWith('Permission denied:'));
}
