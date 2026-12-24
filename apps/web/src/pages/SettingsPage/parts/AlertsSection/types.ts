export type AlertsSectionProps = {
  isAdmin: boolean;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
};
