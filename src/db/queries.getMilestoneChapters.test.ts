import { getDatabase } from './db';
import { getMilestoneChapters } from './queries';

jest.mock('./db', () => ({ getDatabase: jest.fn() }));
jest.mock('./repository', () => ({ ensureUserProjectMembership: jest.fn() }));
jest.mock('../services/storage', () => ({
  getActiveUserId: jest.fn(),
  getUserIdSync: jest.fn(),
}));

describe('getMilestoneChapters', () => {
  it('keeps the raw status beside the stage it is grouped under', async () => {
    const execute = jest.fn().mockResolvedValue({
      rows: [
        {
          id: 7,
          book_id: 1,
          book_name: 'Genesis',
          chapter_number: 1,
          status: 'linguist_check',
          assigned_user_id: 4,
          peer_checker_id: 6,
        },
      ],
    });
    jest.mocked(getDatabase).mockReturnValue({ execute } as never);

    await expect(getMilestoneChapters(580, 4)).resolves.toEqual([
      expect.objectContaining({
        id: 7,
        assignmentStatus: 'linguist_check',
        workflowStage: 'advanced_check',
      }),
    ]);
  });
});
