
export interface ERC20Transfer {
  type: 'ERC20';
  token: string;
  tokenName?: string;
  from: string;
  to: string;
  value: string;
  valueFormatted: string;
  logIndex: number;
}

export interface ERC1155Transfer {
  type: 'ERC1155_SINGLE' | 'ERC1155_BATCH';
  token: string;
  operator: string;
  from: string;
  to: string;
  tokenId?: string;
  tokenIds?: string[];
  value?: string;
  values?: string[];
  logIndex: number;
}
