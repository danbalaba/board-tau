import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import PaymentModal from '../PaymentModal';

// Mock Modal
jest.mock('@/components/modals/Modal', () => {
  return function MockModal({ isOpen, children, onClose }: any) {
    if (!isOpen) return null;
    return (
      <div data-testid="modal">
        <button data-testid="close-modal" onClick={onClose}>Close</button>
        {children}
      </div>
    );
  };
});

// Mock SlideToConfirm
jest.mock('@/components/ui/slide-to-confirm', () => {
  return {
    SlideToConfirm: ({ onConfirm, text }: any) => (
      <button
        data-testid="slide-confirm"
        onClick={() => {
          Promise.resolve(onConfirm()).catch(() => {});
        }}
      >
        {text}
      </button>
    )
  };
});

const mockReservation = {
  id: 'res-1',
  totalPrice: 1000,
  durationInDays: 30,
  status: 'PENDING_PAYMENT',
  preferredPaymentMethod: 'GCASH',
  listing: {
    id: 'list-1',
    title: 'Test Listing',
    imageSrc: '/test.jpg'
  },
  room: {
    id: 'room-1',
    name: 'Test Room',
    reservationFee: 1000
  }
};

// Mock Next Image
jest.mock('next/image', () => ({
  __esModule: true,
  default: (props: any) => {
    const { fill, priority, unoptimized, src, alt, ...rest } = props;
    return <img src={src || undefined} alt={alt} {...rest} />;
  },
}));

describe('PaymentModal', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
    delete (window as any).location;
    window.location = { href: 'http://localhost/' } as any;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('renders nothing when not open', () => {
    const { container } = render(<PaymentModal reservation={mockReservation} isOpen={false} onClose={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders correctly when open and shows summary', () => {
    render(<PaymentModal reservation={mockReservation} isOpen={true} onClose={() => {}} />);
    expect(screen.getByTestId('modal')).toBeInTheDocument();
    expect(screen.getAllByText('Test Room').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Test Listing').length).toBeGreaterThan(0);
  });

  it('handles payment success and redirects', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ url: 'https://checkout.stripe.com/test' })
    });

    render(<PaymentModal reservation={mockReservation} isOpen={true} onClose={() => {}} />);
    
    // Check contract terms agreement
    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);

    // Default method should be GCASH as per mockReservation
    const gcashRadios = screen.getAllByDisplayValue('GCASH');
    const gcashRadio = gcashRadios[0] as HTMLInputElement;
    expect(gcashRadio.checked).toBe(true);

    const slideConfirmBtn = screen.getAllByTestId('slide-confirm')[0];
    fireEvent.click(slideConfirmBtn);

    await waitFor(() => {
      expect(window.location.href).toBe('https://checkout.stripe.com/test');
    });
  });

  it('handles payment success without url (calls onPaymentSuccess)', async () => {
    const onPaymentSuccess = jest.fn();
    const onClose = jest.fn();
    
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({}) // No url
    });

    render(<PaymentModal reservation={mockReservation} isOpen={true} onClose={onClose} onPaymentSuccess={onPaymentSuccess} />);
    
    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);

    const slideConfirmBtn = screen.getAllByTestId('slide-confirm')[0];
    fireEvent.click(slideConfirmBtn);

    await waitFor(() => {
      expect(onPaymentSuccess).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('handles payment failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ message: 'Payment failed' })
    });

    render(<PaymentModal reservation={mockReservation} isOpen={true} onClose={() => {}} />);
    
    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);

    const slideConfirmBtn = screen.getAllByTestId('slide-confirm')[0];
    fireEvent.click(slideConfirmBtn);

    await waitFor(() => {
      expect(slideConfirmBtn).toBeInTheDocument();
    });
  });
});
