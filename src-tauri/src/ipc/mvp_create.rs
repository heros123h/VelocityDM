use super::{dto::CreateDownloadInput, CommandResult};

pub(super) fn handoff_create_download<T>(
    input: CreateDownloadInput,
    create: impl FnOnce(CreateDownloadInput) -> CommandResult<T>,
) -> CommandResult<T> {
    create(input)
}
