import React from 'react';
import { render, screen } from '@testing-library/react';
import LayoutContent from '../LayoutContent';
import { getServerSession } from 'next-auth';
import { db } from '@/lib/db';

// Mock dependencies
jest.mock('next-auth', () => ({
  getServerSession: jest.fn(),
}));

jest.mock('@/lib/auth', () => ({
  authOptions: {},
}));

jest.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: jest.fn(),
    },
  },
}));

jest.mock('../LayoutContentClient', () => {
  return function MockLayoutContentClient({ user, children }: any) {
    return (
      <div data-testid="layout-content-client">
        <div data-testid="user-data">{JSON.stringify(user)}</div>
        <div data-testid="children">{children}</div>
      </div>
    );
  };
});

describe('LayoutContent Component', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders LayoutContentClient without server-side session or DB calls (preserves static/ISR caching)', async () => {
    const jsx = await LayoutContent({ children: <p>Child Content</p> });
    render(jsx as React.ReactElement);

    expect(screen.getByTestId('layout-content-client')).toBeInTheDocument();
    expect(screen.getByTestId('children')).toHaveTextContent('Child Content');
    expect(getServerSession).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});
